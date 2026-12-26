import { existsSync, watch as watchFiles } from "node:fs";
import { join } from "node:path";

import type { Diagnostic } from "./diagnostic.ts";
import { filterComponents, gitIgnored, listComponents } from "./files.ts";
import {
  isScriptProblem,
  lint,
  type LintOptions,
  openSession,
  type Session,
} from "./lint.ts";

/** What a watch knows after a change, for its caller to print. */
interface Update {
  /**
   * `template`: the template rules and a11y checks are in, and bun lint's
   * problems from before the change stand until its new ones are.
   * `done`: everything is in. `removed`: components were deleted.
   */
  stage: "template" | "done" | "removed";
  /** The components this update is about, relative to the root. */
  changed: string[];
  /** Every component's problems, and why the last run failed, if it did. */
  diagnostics: Diagnostic[];
  /** The sources of the components with problems. */
  sources: Map<string, string>;
  /** How many components are watched. */
  files: number;
  /** Milliseconds since the change, to this update. */
  ms: number;
  /** Why it ran: the change, or `bunfig.toml` for a config change. */
  reason: "start" | "change" | "config";
}

interface WatchOptions {
  root: string;
  files: string[];
  /** Only components under these paths, relative to `root`, if any. */
  paths: string[];
  cache: boolean;
  /** `--rule` values, `name: severity`. */
  rules?: readonly string[];
  /** `--type-aware` / `--no-type-aware` for `bun lint`, if set. */
  typeAware?: boolean;
  onUpdate: (update: Update) => void;
}

const CONFIG_FILE = "bunfig.toml";
// Editors save in bursts (a temporary file, a rename, the file), so
// changes within this long are linted together.
const DEBOUNCE_MS = 20;
// Directories whose `.svelte` files aren't the project's.
const SKIPPED = /(^|\/)(node_modules|\.[^/]+)\//;

/**
 * Lints the components, then again each time one changes, with what the
 * first run loaded still in memory: the parser, the config and the cache.
 * The template rules and a11y checks report first, a few milliseconds
 * after a save; bun lint's problems follow when its process is done,
 * which is most of the time a change takes. A change to `bunfig.toml`
 * lints every component again with the new rules.
 */
export async function watchComponents(
  options: WatchOptions,
): Promise<{ close: () => void }> {
  const { root, paths, onUpdate } = options;
  const lintOptions: LintOptions = {
    cache: options.cache,
    ...(options.rules && { rules: options.rules }),
    ...(options.typeAware !== undefined && {
      typeAware: options.typeAware,
    }),
  };
  let session: Session = openSession(root, lintOptions);
  const files = new Set(options.files);
  const byFile = new Map<string, Diagnostic[]>();
  const sources = new Map<string, string>();

  const inScope = (file: string) =>
    paths.length === 0 ||
    paths.some((p) => p === "" || file === p || file.startsWith(`${p}/`));

  const emit = (
    stage: Update["stage"],
    changed: string[],
    started: number,
    reason: Update["reason"],
  ) =>
    onUpdate({
      stage,
      changed,
      diagnostics: [...byFile.values()].flat(),
      sources,
      files: files.size,
      ms: performance.now() - started,
      reason,
    });

  const run = async (changed: string[], reason: Update["reason"]) => {
    const started = performance.now();
    const result = await lint(root, changed, {
      ...lintOptions,
      session,
      onTemplate: (found, analyzed, read) => {
        if (reason === "start" || analyzed.length === 0) return;
        // The new sources, so the problems' lines are the new ones.
        for (const file of analyzed) {
          const source = read.get(file);
          if (source !== undefined) sources.set(file, source);
        }
        // bun lint's problems from before the change stay until its new
        // ones are in, so the list doesn't flicker.
        for (const file of analyzed) {
          byFile.set(file, (byFile.get(file) ?? []).filter(isScriptProblem));
        }
        for (const d of found) byFile.get(d.file)?.push(d);
        emit("template", analyzed, started, reason);
      },
    });
    for (const [file, source] of result.sources) sources.set(file, source);
    for (const file of changed) byFile.set(file, []);
    for (const d of result.diagnostics) byFile.get(d.file)?.push(d);
    emit("done", changed, started, reason);
  };

  let pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> = Promise.resolve();
  let configChanged = false;
  // Whether the last run failed, so the next one lints everything again.
  let failed = false;

  // Shown as `bunfig.toml`'s, since what stops a run once one has worked
  // is a config that doesn't parse or that `bun lint` refuses.
  const fail = (error: unknown, started: number, reason: Update["reason"]) => {
    byFile.set(CONFIG_FILE, [
      {
        file: CONFIG_FILE,
        rule: null,
        severity: "error",
        message: error instanceof Error ? error.message : String(error),
        // Bun says which line only in the message, if at all.
        start: 0,
        end: 0,
      },
    ]);
    emit("done", [], started, reason);
  };

  const lintAll = async () => {
    session = openSession(root, lintOptions);
    // Listed again, since `ignorePatterns` may have changed, and
    // components come and gone with it, as on a checkout.
    const listed = (await listComponents(root)).filter(inScope);
    const present = filterComponents(root, [...files, ...listed]);
    files.clear();
    for (const file of present) files.add(file);
    byFile.clear();
    sources.clear();
    await run(present, "config");
  };

  const lintChanged = async (changed: string[]) => {
    const gone = changed.filter((file) => !existsSync(join(root, file)));
    for (const file of gone) {
      files.delete(file);
      byFile.delete(file);
      sources.delete(file);
      delete session.cache[file];
    }
    // The first run's list leaves out what git ignores, so a new
    // component, such as one a build writes, has to as well.
    const found = filterComponents(root, changed);
    const ignored = await gitIgnored(
      root,
      found.filter((file) => !files.has(file)),
    );
    const present = found.filter((file) => !ignored.has(file));
    for (const file of present) files.add(file);
    if (present.length > 0) await run(present, "change");
    else if (gone.length > 0)
      emit("removed", gone, performance.now(), "change");
  };

  const flush = () => {
    const changed = [...pending];
    const edited = configChanged;
    pending = new Set();
    configChanged = false;
    running = running.then(async () => {
      const started = performance.now();
      const reload = edited || failed;
      try {
        await (reload ? lintAll() : lintChanged(changed));
        failed = false;
      } catch (error) {
        failed = true;
        fail(error, started, reload ? "config" : "change");
      }
    });
  };

  const watcher = watchFiles(root, { recursive: true }, (_event, name) => {
    if (!name) return;
    const file = name.toString().replaceAll("\\", "/");
    if (file === CONFIG_FILE) configChanged = true;
    else if (file.endsWith(".svelte") && !SKIPPED.test(file) && inScope(file))
      pending.add(file);
    else return;
    clearTimeout(timer);
    timer = setTimeout(flush, DEBOUNCE_MS);
  });

  // Watching starts before the first run, so a save while it runs, or
  // the moment its result shows, is linted after it.
  running = run([...files], "start");
  try {
    await running;
  } catch (error) {
    clearTimeout(timer);
    watcher.close();
    throw error;
  }

  return {
    close: () => {
      clearTimeout(timer);
      watcher.close();
    },
  };
}
