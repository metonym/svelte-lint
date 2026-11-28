import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { count, select } from "./api.ts";
import { readBunfig, tableOf } from "./config.ts";
import type { Diagnostic } from "./diagnostic.ts";
import { checkRules, lint, lintAndFix } from "./lint.ts";
import {
  ASCII_GLYPHS,
  handleInterrupt,
  type Look,
  UNICODE_GLYPHS,
  waitingLine,
  wantsAscii,
  wantsRedraw,
} from "./live.ts";
import {
  agentVariableOf,
  defaultFormat,
  type Format,
  report,
} from "./report.ts";
import {
  createPaint,
  fitHelp,
  PLAIN,
  plural,
  SEPARATOR,
  wantsColor,
} from "./terminal.ts";
import { watchComponents } from "./watch.ts";

const HELP = `Usage: svelte-lint [options] [paths...]

Lints Svelte components: their scripts and markup expressions with
\`bun lint\` and the [lint] rules in bunfig.toml, and their markup with
the template rules and a11y checks [svelte-lint] turns on.

  --fix                 Apply the fixes, then lint the fixed components again
  --staged              Only the components staged in git
  --changed[=<ref>]     Only the components that differ from <ref>, committed
                        or not (default: the default branch)
  --watch               Lint again each time a component or bunfig.toml
                        changes
  --format <name>       pretty, agent, json or github (default: agent for a
                        coding agent: AGENT, AI_AGENT, CLAUDECODE,
                        CODEX_CI or CODEX_THREAD_ID set, and not to 0,
                        which it says on stderr; else pretty;
                        SVELTE_LINT_FORMAT sets another)
  --rule <name: level>  Set a rule for this run, as bun lint takes it:
                        --rule 'eqeqeq: [error, smart]'; a svelte/ rule
                        sets that template rule. Repeatable
  --quiet               Report errors only
  --list-files          Print the components a run would lint, and exit
  --max-warnings <n>    Exit 1 on more warnings than this (default: [lint]'s
                        maxWarnings)
  --no-cache            Lint every component, and keep no cache
  --color, --no-color   Force color on or off
  -h, --help            Show this help
  -v, --version         Show the version

Exits 1 on an error, or on more warnings than --max-warnings.`;

const FORMATS: readonly Format[] = ["pretty", "agent", "json", "github"];
const isFormat = (value: string): value is Format =>
  FORMATS.some((format) => format === value);

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
const WHOLE_NUMBER = /^\d+$/;

const OPTIONS = {
  fix: { type: "boolean" },
  staged: { type: "boolean" },
  changed: { type: "string" },
  watch: { type: "boolean" },
  format: { type: "string" },
  "max-warnings": { type: "string" },
  rule: { type: "string", multiple: true },
  quiet: { type: "boolean" },
  "list-files": { type: "boolean" },
  "no-cache": { type: "boolean" },
  color: { type: "boolean" },
  "no-color": { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

function parse(argv: string[]) {
  return parseArgs({
    // `--changed` takes an optional ref, which parseArgs can't: an empty
    // one means the default branch.
    args: argv.map((arg) => (arg === "--changed" ? "--changed=" : arg)),
    allowPositionals: true,
    options: OPTIONS,
  });
}

// Bun paints console.error red on a terminal, a coding agent's too, so
// messages go to stderr as written.
const warn = (text: string) => {
  process.stderr.write(`${text}\n`);
};

const QUOTED = /'([^' ]+)/;

// A run called wrong, in one line that names the nearest option, as
// `unknown option --wath (did you mean --watch?)`, since the whole usage
// would bury it.
function usageLine(error: unknown): string {
  const message = messageOf(error);
  const code =
    error instanceof Error && "code" in error ? error.code : undefined;
  if (code !== "ERR_PARSE_ARGS_UNKNOWN_OPTION")
    return `svelte-lint: ${message.split("\n")[0]} (see --help)`;
  // compat: Bun names a short option in a group without its dash.
  const named = QUOTED.exec(message)?.[1] ?? "";
  const flag = named.startsWith("-") ? named : `-${named}`;
  const near = nearestOption(flag);
  return `svelte-lint: unknown option ${flag} (${near ? `did you mean ${near}?` : "see --help"})`;
}

// A long option within a third of its length in edits, so a typo finds
// its flag and another word finds none.
function nearestOption(flag: string): string | undefined {
  if (!flag.startsWith("--")) return undefined;
  const typed = flag.slice(2);
  let nearest: string | undefined;
  let best = Math.max(1, Math.floor(typed.length / 3)) + 1;
  for (const name of Object.keys(OPTIONS)) {
    const edits = distance(typed, name);
    if (edits < best) {
      nearest = `--${name}`;
      best = edits;
    }
  }
  return nearest;
}

// Edits from one word to the other, a swap of two neighbors counting as
// one, since typing fast swaps letters, as in `--hlep`.
function distance(a: string, b: string): number {
  const width = b.length + 1;
  const cells = Array.from({ length: (a.length + 1) * width }, (_, k) =>
    k < width ? k : k % width === 0 ? k / width : 0,
  );
  const at = (i: number, j: number) => cells[i * width + j] ?? 0;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      let edits = Math.min(
        at(i - 1, j) + 1,
        at(i, j - 1) + 1,
        at(i - 1, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        edits = Math.min(edits, at(i - 2, j - 2) + 1);
      cells[i * width + j] = edits;
    }
  return at(a.length, b.length);
}

/** Runs the CLI and returns its exit code. */
export async function main(argv: string[]): Promise<0 | 1 | 2> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    warn(usageLine(error));
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    const { stdout } = process;
    console.log(
      fitHelp(HELP, stdout.isTTY === true, stdout.columns, { words: "keep" }),
    );
    return 0;
  }
  if (values.version) {
    const { version } = await import("../package.json");
    console.log(version);
    return 0;
  }
  const env = process.env;
  const chosen = values.format === undefined ? defaultFormat(env) : undefined;
  const format = values.format ?? chosen?.format ?? "pretty";
  if (chosen?.agentVariable) {
    warn(
      `svelte-lint: ${chosen.agentVariable} is set, so --format agent; pass --format or set SVELTE_LINT_FORMAT for another.`,
    );
  }
  if (!isFormat(format)) {
    warn(`--format takes ${FORMATS.join(", ")}, not ${format}`);
    return 2;
  }
  if (values.watch && (values.fix || values.staged || values.changed != null)) {
    warn(
      "--watch takes none of --fix, --staged and --changed: a fix would change the files it watches.",
    );
    return 2;
  }
  if (values.staged && values.changed != null) {
    warn("--staged and --changed each pick the components: use one.");
    return 2;
  }
  try {
    checkRules(values.rule ?? []);
  } catch (error) {
    warn(messageOf(error));
    return 2;
  }
  const maxWarnings = values["max-warnings"];
  if (maxWarnings != null && !WHOLE_NUMBER.test(maxWarnings)) {
    warn(
      `--max-warnings takes a whole number of 0 or more, not ${maxWarnings}`,
    );
    return 2;
  }
  // A coding agent reads escape codes as noise, whatever the format.
  const agent = agentVariableOf(env) !== undefined;
  const forced = values.color ?? (values["no-color"] ? false : undefined);
  const color = wantsColor(forced, process.stdout.isTTY === true, env, agent);
  const cache = !values["no-cache"];
  // Warnings are neither printed nor counted, as with bun lint's
  // --quiet, so a quiet run can't fail on --max-warnings.
  const quiet = <D extends { severity: string }>(diagnostics: D[]): D[] =>
    values.quiet
      ? diagnostics.filter((d) => d.severity === "error")
      : diagnostics;
  const started = performance.now();

  let selected: Awaited<ReturnType<typeof select>>;
  try {
    selected = await select(resolve(process.cwd()), positionals, {
      staged: values.staged,
      changed: values.changed === "" ? true : values.changed,
    });
  } catch (error) {
    warn(messageOf(error));
    return 2;
  }
  const { root, files, paths, skipped } = selected;
  if (values["list-files"]) {
    if (files.length > 0) console.log(files.join("\n"));
    return 0;
  }
  const rules = values.rule ?? [];
  for (const { path, reason } of skipped) {
    warn(
      reason === "ignored"
        ? `warning: ${path} isn't linted: ignorePatterns in bunfig.toml skip it.`
        : `warning: ${path} isn't linted: it isn't a .svelte file.`,
    );
  }

  if (values.watch) {
    return watchMode({
      watch: { root, files, paths, cache, rules },
      show: (update) =>
        report(
          quiet(update.diagnostics),
          update.sources,
          format,
          color,
          update.files,
          update.ms,
        ),
      quiet,
      forced,
      agent,
      env,
    });
  }

  const run = values.fix ? lintAndFix : lint;
  let result: Awaited<ReturnType<typeof run>>;
  try {
    result = await run(root, files, { cache, rules });
  } catch (error) {
    warn(messageOf(error));
    return 2;
  }
  const diagnostics = quiet(result.diagnostics);
  const output = report(
    diagnostics,
    result.sources,
    format,
    color,
    files.length,
    performance.now() - started,
  );
  if (output) console.log(output);

  const lintConfig = tableOf(readBunfig(root).lint);
  const limit = Number(maxWarnings ?? lintConfig.maxWarnings ?? -1);
  const { errors, warnings } = count(diagnostics);
  return errors > 0 || (limit >= 0 && warnings > limit) ? 1 : 0;
}

type Update = Parameters<Parameters<typeof watchComponents>[0]["onUpdate"]>[0];

interface WatchMode {
  watch: Omit<Parameters<typeof watchComponents>[0], "onUpdate">;
  /** The update's report, in the run's format. */
  show: (update: Update) => string;
  quiet: (diagnostics: Diagnostic[]) => Diagnostic[];
  forced: boolean | undefined;
  agent: boolean;
  env: Record<string, string | undefined>;
}

const CLEAR_SCREEN = "\x1b[2J\x1b[H";

// The report goes on stdout and what it waits for on stderr, so a
// program reading the report never parses a status line. Each run starts
// from a clear screen only on a terminal no coding agent reads, as
// `tsc --watch` does; anywhere else, runs follow each other. Ctrl-C prints
// what the last run found, since its report is already on screen.
async function watchMode(options: WatchMode): Promise<never> {
  const { stdout, stderr } = process;
  const { env } = options;
  const clears = wantsRedraw(stdout.isTTY === true, env, options.agent);
  const erases = wantsRedraw(stderr.isTTY === true, env, options.agent);
  const paints = wantsColor(
    options.forced,
    stderr.isTTY === true,
    env,
    options.agent,
  );
  const look: Look = {
    paint: paints ? createPaint() : PLAIN,
    glyphs: wantsAscii(env) ? ASCII_GLYPHS : UNICODE_GLYPHS,
    columns: stderr.columns || 80,
  };
  const keys = erases ? [{ key: "ctrl-c", does: "stop" }] : [];
  const state: { last?: Update; runs: number; close: () => void } = {
    runs: 0,
    close: () => {},
  };
  handleInterrupt({
    process,
    write: (text) => stderr.write(text),
    terminal: erases,
    // Without the erase, the line needs its own start, since the
    // terminal's ^C echo ends the line before.
    echo: erases ? "erase" : stderr.isTTY === true ? "newline" : "keep",
    onStop: () => {
      state.close();
      stderr.write(`${stopLine(look, state.last, options.quiet)}\n`);
    },
  });
  const watcher = await watchComponents({
    ...options.watch,
    onUpdate: (update) => {
      state.last = update;
      const lead = clears ? CLEAR_SCREEN : state.runs > 0 ? "\n" : "";
      state.runs += 1;
      stdout.write(`${lead}${options.show(update)}\n`);
      stderr.write(`${statusLines(update, look, keys).join("\n")}\n`);
    },
  });
  state.close = watcher.close;
  return new Promise<never>(() => {});
}

// What an update did, then what the watch waits for, unless it's
// still running.
function statusLines(
  update: Update,
  look: Look,
  keys: { key: string; does: string }[],
): string[] {
  const { paint } = look;
  const what =
    update.reason === "config"
      ? "bunfig.toml"
      : update.changed.length === 1
        ? (update.changed[0] ?? "")
        : plural(update.changed.length, "file");
  if (update.stage === "template")
    return [paint.dim(`${what} changed · template checked, bun lint next…`)];
  const waiting = waitingLine(look, plural(update.files, "file"), keys);
  if (update.stage === "removed")
    return [paint.dim(`Removed ${update.changed.join(", ")}`), waiting];
  if (update.reason === "start") return [waiting];
  return [paint.dim(`${what} changed`), waiting];
}

// The glyphs, not terminal.ts's closing line, so a locale that isn't
// UTF-8 gets ASCII.
function stopLine(
  look: Look,
  last: Update | undefined,
  quiet: (diagnostics: Diagnostic[]) => Diagnostic[],
): string {
  const { paint, glyphs } = look;
  const line = (mark: string, detail: string) =>
    `${mark} Stopped watching${paint.dim(`${SEPARATOR}${detail}`)}`;
  if (last === undefined)
    return line(paint.dim(glyphs.skipped), "the first lint hadn't finished");
  const diagnostics = quiet(last.diagnostics);
  const { errors, warnings } = count(diagnostics);
  const files = plural(last.files, "file");
  if (errors + warnings === 0)
    return line(paint.good(glyphs.done), `no problems in ${files}`);
  const found = [
    ...(errors > 0 ? [plural(errors, "error")] : []),
    ...(warnings > 0 ? [plural(warnings, "warning")] : []),
  ].join(" and ");
  const where = new Set(diagnostics.map((d) => d.file)).size;
  const mark =
    errors > 0 ? paint.bad(glyphs.failed) : paint.warn(glyphs.failed);
  const of = where === last.files ? "" : `${where} of `;
  return line(mark, `${found} in ${of}${files}`);
}
