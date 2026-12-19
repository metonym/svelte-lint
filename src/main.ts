// The CLI's front: its flags, help and version. It imports no other
// module up front: --version and a usage error load only this file,
// --help terminal.ts to fit the help, and a lint its own modules (run.ts),
// each opt-in flag's when chosen.
import { parseArgs } from "node:util";

const HELP = `Usage: svelte-lint [options] [paths...]

Lints Svelte components: their scripts and markup expressions with
\`bun lint\` and the [lint] rules in bunfig.toml, and their markup with
the template rules and a11y checks [svelte-lint] turns on.

  --fix                 Apply the fixes, then lint the fixed components again
  --fix-suggestions     With --fix, apply a problem's first suggestion
                        where it has no fix, as bun lint does
  --type-aware          Also run the rules that need types, as
                        bun lint --type-aware does (--no-type-aware turns
                        [lint]'s typeAware off)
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

const OPTIONS = {
  fix: { type: "boolean" },
  "fix-suggestions": { type: "boolean" },
  "type-aware": { type: "boolean" },
  "no-type-aware": { type: "boolean" },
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

/** The flags and paths of a run, as `run.ts` takes them. */
export type Parsed = ReturnType<
  typeof parseArgs<{
    args: string[];
    allowPositionals: true;
    options: typeof OPTIONS;
  }>
>;

function parse(argv: string[]): Parsed {
  return parseArgs({
    // `--changed` takes an optional ref, which parseArgs can't: an empty
    // one means the default branch.
    args: argv.map((arg) => (arg === "--changed" ? "--changed=" : arg)),
    allowPositionals: true,
    options: OPTIONS,
  });
}

const QUOTED = /'([^' ]+)/;

// A run called wrong, in one line that names the nearest option, as
// `unknown option --wath (did you mean --watch?)`, since the whole usage
// would bury it.
function usageLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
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
    // As written, not console.error, which Bun paints red on a terminal.
    process.stderr.write(`${usageLine(error)}\n`);
    return 2;
  }
  const { values } = parsed;
  if (values.help) {
    const { fitHelp } = await import("./terminal.ts");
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
  const { run } = await import("./run.ts");
  return run(parsed, process.env);
}
