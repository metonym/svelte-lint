import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Analysis, CompilerWarning, Job } from "./analyze.ts";
import { mapLimit } from "./bounded.ts";
import { cacheKey, type Entry, hash, loadCache, saveCache } from "./cache.ts";
import {
  codeSeverity,
  COMPILER_CODES,
  readsOtherFiles,
  rulesFor,
  type Severity,
  splitRules,
  tableOf,
  templateConfig,
} from "./config.ts";
import { type Diagnostic, lineStarts, position } from "./diagnostic.ts";
import type { Component } from "./script-rules.ts";
import { isSuppressed, parseSuppressions } from "./suppress.ts";
import { templateRules } from "./template-rules.ts";

// The compiler warnings `svelte/compiler` sets, without the a11y ones.
const OTHER_CODES = COMPILER_CODES.filter((code) => !code.startsWith("a11y_"));

// Batches to analyze and lint in turn: each bun lint process costs about
// 35 ms to start, so a few, and none below a couple hundred components.
const BATCHES = 4;
const PER_BATCH = 200;
// Files read at once, so a large project stays well under macOS's
// default limit of 256 open files.
const OPEN_FILES = 64;

/**
 * Every template rule and compiler pass is on unless `[svelte-lint]` turns
 * it off.
 */
const DEFAULT_RULES: Record<string, Severity> = {
  ...Object.fromEntries(
    Object.entries(templateRules).map(([name, rule]) => [
      name,
      rule.level ?? "error",
    ]),
  ),
  "svelte/a11y": "error",
  // Warnings, as Svelte reports them.
  "svelte/compiler": "warn",
};

// `resolve()` arrived in SvelteKit 2.26, so the rule that asks for it is
// on only where that SvelteKit is installed, from `root` up as Bun
// resolves it. A plain Svelte app's links have no base path to add.
const KIT_RULE = "svelte/no-navigation-without-resolve";

function readKitVersion(root: string): string | undefined {
  for (let dir = root; ; dir = dirname(dir)) {
    const manifest = join(dir, "node_modules/@sveltejs/kit/package.json");
    if (existsSync(manifest)) {
      const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
      const version: unknown =
        typeof parsed === "object" && parsed !== null
          ? Reflect.get(parsed, "version")
          : undefined;
      return typeof version === "string" ? version : undefined;
    }
    if (dirname(dir) === dir) return undefined;
  }
}

export function kitHasResolve(version: string | undefined): boolean {
  const [major = 0, minor = 0] = (version ?? "").split(".").map(Number);
  return major > 2 || (major === 2 && minor >= 26);
}

interface LintResult {
  diagnostics: Diagnostic[];
  sources: Map<string, string>;
}

export const byPosition = (a: Diagnostic, b: Diagnostic): number =>
  a.file.localeCompare(b.file) || a.start - b.start;

/**
 * The config and cache a run reads, which watch mode keeps between runs
 * instead of reading them again.
 */
export interface Session {
  bunfig: Record<string, unknown>;
  config: ReturnType<typeof templateConfig>;
  key: string;
  /** `--rule` values for `bun lint`. */
  scriptRules: string[];
  cache: Record<string, Entry>;
  /**
   * Whether a rule reads other files, such as `import/no-cycle`: then a
   * component's own text doesn't decide its problems, and none are cached.
   */
  crossFile: boolean;
  /** `--type-aware` / `--no-type-aware` for `bun lint`, if set. */
  typeAware?: boolean;
  /** A problem's first suggestion counts as its fix. */
  fixSuggestions?: boolean;
}

// Throws for a `--rule` value svelte-lint can't apply, before any work.
export function checkRules(rules: readonly string[]): void {
  splitRules(rules, Object.keys(DEFAULT_RULES));
}

export function openSession(
  root: string,
  options: {
    cache: boolean;
    rules?: readonly string[];
    typeAware?: boolean;
    fixSuggestions?: boolean;
  } = { cache: true },
): Session {
  const bunfigPath = join(root, "bunfig.toml");
  const bunfigText = existsSync(bunfigPath)
    ? readFileSync(bunfigPath, "utf8")
    : "";
  const bunfig = tableOf(Bun.TOML.parse(bunfigText));
  const { template, script } = splitRules(
    options.rules ?? [],
    Object.keys(DEFAULT_RULES),
  );
  const kit = kitHasResolve(readKitVersion(root));
  const defaults: Record<string, Severity> = kit
    ? DEFAULT_RULES
    : { ...DEFAULT_RULES, [KIT_RULE]: "off" };
  // The rules a run sets change its problems, so they're part of the key,
  // as is whether the SvelteKit rule is on by default.
  const key = cacheKey(
    [
      bunfigText,
      ...(options.rules ?? []),
      kit ? "kit" : "",
      `typeAware=${options.typeAware ?? ""}`,
      `fixSuggestions=${options.fixSuggestions ?? ""}`,
    ].join("\0"),
  );
  const crossFile = readsOtherFiles(bunfig, script, options.typeAware);
  return {
    bunfig,
    config: { ...templateConfig(bunfig, defaults), forced: template },
    scriptRules: script,
    key,
    cache: options.cache && !crossFile ? loadCache(root, key) : {},
    crossFile,
    ...(options.typeAware !== undefined && {
      typeAware: options.typeAware,
    }),
    ...(options.fixSuggestions !== undefined && {
      fixSuggestions: options.fixSuggestions,
    }),
  };
}

export interface LintOptions {
  cache: boolean;
  /** `--rule` values, `name: severity`, over bunfig.toml's. */
  rules?: readonly string[];
  /** `--type-aware` / `--no-type-aware` for `bun lint`, if set. */
  typeAware?: boolean;
  /** A problem's first suggestion counts as its fix. */
  fixSuggestions?: boolean;
  /** Reuse the config and cache of earlier runs. */
  session?: Session;
  /**
   * Called with the problems the template rules and the a11y checks find
   * in the components that changed, before bun lint's are in.
   */
  onTemplate?: (
    diagnostics: Diagnostic[],
    files: string[],
    sources: Map<string, string>,
  ) => void;
}

/** Whether `bun lint` reported it, rather than svelte-lint itself. */
export const isScriptProblem = (d: Diagnostic): boolean =>
  d.rule !== null && !d.rule.startsWith("svelte/");

/**
 * Lints `files`, paths relative to `root`, with the config in `root`'s
 * `bunfig.toml`. A component whose source hasn't changed since the last
 * run gets its problems from `node_modules/.cache/svelte-lint` without
 * being read, parsed or linted.
 */
export async function lint(
  root: string,
  files: string[],
  options: LintOptions = { cache: true },
): Promise<LintResult> {
  const session = options.session ?? openSession(root, options);
  const { bunfig, config, key, cache, scriptRules: extraRules } = session;

  const sources = new Map<string, string>();
  const meta = new Map<string, { hash: string; size: number; mtime: number }>();
  let changed = false;
  const severities = new Map<string, Record<string, Severity>>();
  const diagnostics: Diagnostic[] = [];
  const jobs: Job[] = [];
  // Unchanged since the last run, by size and time, so not read at all
  // unless its problems are printed. The rest are read in parallel, 2 to
  // 10x faster than one at a time.
  const stats = files.map((file) => ({
    file,
    stat: statSync(join(root, file)),
  }));
  const unchanged = stats.map(({ file, stat }) => {
    const cached = cache[file];
    return (
      cached != null &&
      !session.crossFile &&
      cached.size === stat.size &&
      cached.mtime === stat.mtimeMs
    );
  });
  const read = await mapLimit(files, OPEN_FILES, async (file, n) =>
    !unchanged[n] || (cache[file]?.diagnostics.length ?? 0) > 0
      ? Bun.file(join(root, file)).text()
      : undefined,
  );
  for (const [n, { file, stat }] of stats.entries()) {
    const cached = cache[file];
    const source = read[n];
    if (source !== undefined) sources.set(file, source);
    if (unchanged[n] && cached) {
      diagnostics.push(...cached.diagnostics);
      continue;
    }
    const size = stat.size;
    const mtime = stat.mtimeMs;
    const sourceHash = hash(source ?? "");
    meta.set(file, { hash: sourceHash, size, mtime });
    // Touched, as by a checkout, but the same.
    if (cached?.hash === sourceHash && !session.crossFile) {
      cache[file] = { ...cached, size, mtime };
      changed = true;
      diagnostics.push(...cached.diagnostics);
      continue;
    }
    const rules = rulesFor(config, file);
    severities.set(file, rules);
    jobs.push({
      file,
      source: source ?? "",
      // Unused-ignore compares against every warning, on or off.
      compiler:
        OTHER_CODES.some((code) => codeSeverity(rules, code) !== "off") ||
        rules["svelte/no-unused-svelte-ignore"] !== "off",
    });
  }

  // The parser and bun lint's runner load only when something changed.
  const [analysis, scriptRules] =
    jobs.length > 0
      ? await Promise.all([import("./analyze.ts"), import("./script-rules.ts")])
      : [null, null];
  // bun lint runs in its own process, so it lints each batch while the
  // next one is analyzed here.
  const analyses: Analysis[] = [];
  const started: { done: Promise<Map<string, Diagnostic[]>> }[] = [];
  const batches = Math.min(BATCHES, Math.ceil(jobs.length / PER_BATCH));
  scriptRules?.prepareModules(root, bunfig, files);
  for (let n = 0; analysis && scriptRules && n < batches; n++) {
    const batch = jobs
      .slice(
        Math.floor((n * jobs.length) / batches),
        Math.floor(((n + 1) * jobs.length) / batches),
      )
      .map(analysis.analyze);
    analyses.push(...batch);
    const components: Component[] = batch.flatMap((a) =>
      a.module
        ? [
            {
              file: a.file,
              source: sources.get(a.file) ?? "",
              module: a.module,
            },
          ]
        : [],
    );
    // eslint-disable-next-line no-await-in-loop -- awaits the writes and the spawn, not the lint
    const lintStarted = await scriptRules.startScriptLint(
      root,
      components,
      n,
      extraRules,
      {
        ...(session.typeAware !== undefined && {
          typeAware: session.typeAware,
        }),
        ...(session.fixSuggestions !== undefined && {
          fixSuggestions: session.fixSuggestions,
        }),
      },
    );
    started.push(lintStarted);
  }
  options.onTemplate?.(
    analyses.flatMap((a) =>
      collect(
        a,
        severities.get(a.file) ?? {},
        [],
        a.compiler ?? [],
        sources.get(a.file) ?? "",
      ),
    ),
    analyses.map((a) => a.file),
    sources,
  );
  const scripts = new Map<string, Diagnostic[]>();
  // eslint-disable-next-line no-restricted-syntax -- awaits lints already running, one per batch, at most BATCHES
  for (const result of await Promise.all(started.map((s) => s.done))) {
    for (const [file, found] of result) scripts.set(file, found);
  }
  for (const analyzed of analyses) {
    const found = collect(
      analyzed,
      severities.get(analyzed.file) ?? {},
      scripts.get(analyzed.file) ?? [],
      analyzed.compiler ?? [],
      sources.get(analyzed.file) ?? "",
    );
    cache[analyzed.file] = {
      ...(meta.get(analyzed.file) ?? { hash: "", size: -1, mtime: -1 }),
      diagnostics: found,
    };
    diagnostics.push(...found);
  }
  if (options.cache && !session.crossFile && (jobs.length > 0 || changed)) {
    // Drop components that are gone; watch mode drops them as they go.
    if (!options.session) {
      for (const file of Object.keys(cache)) {
        if (!existsSync(join(root, file))) delete cache[file];
      }
    }
    saveCache(root, key, cache);
  }
  return { diagnostics: diagnostics.sort(byPosition), sources };
}

/**
 * A warning's likely cause, where Svelte's message doesn't say it. Svelte
 * matches a scoped selector against the template, so a class or
 * attribute the script sets matches nothing, and Svelte drops the rule.
 */
const COMPILER_HINTS: Record<string, string> = {
  css_unused_selector:
    "If the script sets the class or attribute, wrap that part in `:global(...)`, as in `.item:global([data-open])`.",
};

/**
 * How to fix or silence a compiler warning. Svelte silences a warning in
 * `<style>` only with a comment above the `<style>` tag, for the whole
 * block; a comment above the selector doesn't.
 */
function compilerHelp(code: string): string {
  const ignore = `<!-- svelte-ignore ${code} -->`;
  const where = code.startsWith("css_") ? "the `<style>` tag" : "it";
  const hint = COMPILER_HINTS[code];
  return hint
    ? `${hint} Otherwise fix it, or add ${ignore} above ${where}.`
    : `Fix it, or add ${ignore} above ${where}.`;
}

/**
 * A component's problems, with each template rule and compiler warning at
 * its configured severity.
 */
function collect(
  analysis: Analysis,
  rules: Record<string, Severity>,
  scripts: Diagnostic[],
  compiler: CompilerWarning[],
  source: string,
): Diagnostic[] {
  if (analysis.syntax) return [analysis.syntax];
  const found: Diagnostic[] = [...scripts];
  // Parsing the comments costs a scan, so only a source that names a
  // directive pays it; without one nothing is suppressed.
  const suppressions = source.includes("eslint-disable")
    ? parseSuppressions(source)
    : [];
  const starts = suppressions.length > 0 ? lineStarts(source) : undefined;
  for (const d of analysis.template) {
    const level = rules[d.rule ?? ""] ?? "off";
    if (level === "off") continue;
    if (
      starts &&
      isSuppressed(suppressions, position(starts, d.start).line, d.rule)
    )
      continue;
    found.push({ ...d, severity: level });
  }
  for (const warnings of [analysis.a11y, compiler]) {
    for (const warning of warnings) {
      const level = codeSeverity(rules, warning.code);
      if (level === "off") continue;
      found.push({
        file: analysis.file,
        rule: `svelte/${warning.code}`,
        severity: level,
        // The first line; the second links to the docs.
        message: warning.message.split("\n")[0] ?? warning.message,
        start: warning.start,
        end: warning.end,
        help: compilerHelp(warning.code),
      });
    }
  }
  return found;
}
