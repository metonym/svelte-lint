import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { Analysis } from "./analyze.ts";
import { mapLimit } from "./bounded.ts";
import { isTable, moduleBunfig, SvelteLintError } from "./config.ts";
import { type Diagnostic, type Fix, lineStarts, offset } from "./diagnostic.ts";
import { toSource } from "./emit.ts";
import { mirror } from "./mirror.ts";

/** A component and its module, for `bun lint`. */
export interface Component {
  file: string;
  source: string;
  module: NonNullable<Analysis["module"]>;
}

interface EslintMessage {
  ruleId: string | null;
  severity: 1 | 2;
  message: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  fix?: { range: [number, number]; text: string };
  suggestions?: {
    desc?: string;
    messageId?: string;
    message?: string;
    fix: { range: [number, number]; text: string };
  }[];
}

interface EslintResult {
  filePath: string;
  messages: EslintMessage[];
}

// Only the fields read are checked, since the rest is bun lint's own.
function isEslintResult(value: unknown): value is EslintResult {
  return (
    isTable(value) &&
    typeof value.filePath === "string" &&
    Array.isArray(value.messages)
  );
}

const SEPARATOR = /[\\/]/;
// Modules written at once, so a large project stays well under
// macOS's default limit of 256 open files.
const OPEN_FILES = 64;

const modulePath = (component: Component): string =>
  `${component.file}.${component.module.typescript ? "ts" : "js"}`;

/**
 * The temporary folder as the file system spells it. On Windows,
 * `tmpdir()` may use short names, such as `RUNNER~1`, which an import
 * resolves to the long ones: a module seen under both spellings is two
 * modules, and `import/no-cycle` finds no cycle through it.
 */
const TMP = realpathSync.native(tmpdir());

/**
 * The folder of modules for `root`: outside it, so its `.gitignore`
 * doesn't hide them.
 */
const moduleDir = (root: string): string =>
  join(
    TMP,
    `svelte-lint-${createHash("sha1").update(root).digest("hex").slice(0, 8)}`,
  );

/**
 * Readies the folder of modules for a run that lints `files`, the
 * components a run selected: its `bunfig.toml`, and the project around
 * the modules, so imports resolve as they do in the project.
 */
export function prepareModules(
  root: string,
  bunfig: Record<string, unknown>,
  files: string[],
): void {
  const dir = moduleDir(root);
  mkdirSync(dir, { recursive: true });
  writeIfChanged(join(dir, "bunfig.toml"), moduleBunfig(bunfig, root));
  mirror(root, dir, files);
}

/**
 * Starts linting the components' scripts and markup expressions with
 * `bun lint`, in the folder `prepareModules` readied: it returns once the
 * modules are written and `bun lint` runs, so the caller can analyze more
 * components meanwhile. `done` has the problems mapped back to the
 * components, by file. Each batch needs its own `id`.
 */
export async function startScriptLint(
  root: string,
  components: Component[],
  id = 0,
  rules: readonly string[] = [],
  flags: { typeAware?: boolean; fixSuggestions?: boolean } = {},
): Promise<{ done: Promise<Map<string, Diagnostic[]>> }> {
  const byFile = new Map<string, Diagnostic[]>(
    components.map((c) => [c.file, []]),
  );
  if (components.length === 0) return { done: Promise.resolve(byFile) };
  const dir = moduleDir(root);
  const byModule = new Map<string, Component>();
  for (const component of components)
    byModule.set(modulePath(component), component);
  for (const folder of new Set(
    [...byModule.keys()].map((path) => dirname(join(dir, path))),
  )) {
    mkdirSync(folder, { recursive: true });
  }
  // In parallel, 3x faster than one at a time. bun lint keeps no cache, so
  // there's no modification time to preserve by skipping unchanged ones.
  await mapLimit([...byModule], OPEN_FILES, async ([path, component]) => {
    const module = join(dir, path);
    // A link here is a project file whose name differs only in case,
    // `counter.svelte.ts` beside `Counter.svelte`, on a file system that
    // ignores case, as macOS's does: writing through it would replace the
    // project's file.
    if (lstatSync(module, { throwIfNoEntry: false })?.isSymbolicLink())
      unlinkSync(module);
    await Bun.write(module, component.module.code);
    // The link `mirror` made stands in for the module until now. Only
    // ever a link: the component itself is in the project.
    const link = join(dir, component.file);
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink())
      unlinkSync(link);
  });
  // Per process too: another run, such as `--watch`, may lint the
  // same project.
  const report = join(dir, `.report-${process.pid}-${id}.json`);
  rmSync(report, { force: true });
  const child = Bun.spawn(
    [
      process.execPath,
      `--config=${join(dir, "bunfig.toml")}`,
      "lint",
      "--no-script",
      "--format=json",
      `--output-file=${report}`,
      ...(flags.typeAware === true
        ? ["--type-aware"]
        : flags.typeAware === false
          ? ["--no-type-aware"]
          : []),
      ...rules.map((rule) => `--rule=${rule}`),
      ...byModule.keys(),
    ],
    { cwd: dir, stdout: "pipe", stderr: "pipe" },
  );
  return {
    done: collectReport(child, report, byModule, byFile, flags.fixSuggestions),
  };
}

async function collectReport(
  child: Bun.Subprocess<"ignore", "pipe", "pipe">,
  report: string,
  byModule: Map<string, Component>,
  byFile: Map<string, Diagnostic[]>,
  fixSuggestions?: boolean,
): Promise<Map<string, Diagnostic[]>> {
  const [stderr] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (!existsSync(report)) {
    throw new SvelteLintError(
      "SL_BUN_LINT_FAILED",
      `bun lint didn't write a report: svelte-lint needs a Bun with \`bun lint\`, 1.4.5 or a canary build, and runs ${process.execPath} (${Bun.version}).\n${stderr}`,
    );
  }
  const parsed: unknown = JSON.parse(readFileSync(report, "utf8"));
  const results = Array.isArray(parsed) ? parsed.filter(isEslintResult) : [];
  rmSync(report, { force: true });
  for (const result of results) {
    if (result.messages.length === 0) continue;
    const component = moduleFor(byModule, result.filePath);
    if (!component) continue;
    const starts = lineStarts(component.module.code);
    const list = byFile.get(component.file) ?? [];
    for (const message of result.messages) {
      const diagnostic = toDiagnostic(
        component,
        starts,
        message,
        fixSuggestions,
      );
      if (diagnostic && !isSvelteIdiom(component, diagnostic))
        list.push(diagnostic);
    }
  }
  return byFile;
}

/**
 * The component whose module bun lint reports at `filePath`: the longest
 * trailing run of its segments that names a module. Not by stripping the
 * temporary folder's path, which on Windows bun lint may spell with other
 * separators, casing or long names than `tmpdir()` does.
 */
export function moduleFor<T>(
  byModule: Map<string, T>,
  filePath: string,
): T | undefined {
  const segments = filePath.split(SEPARATOR);
  for (let n = 0; n < segments.length; n++) {
    const component = byModule.get(segments.slice(n).join("/"));
    if (component) return component;
  }
  return undefined;
}

function writeIfChanged(path: string, text: string): void {
  if (existsSync(path) && readFileSync(path, "utf8") === text) return;
  writeFileSync(path, text);
}

function toDiagnostic(
  component: Component,
  starts: number[],
  message: EslintMessage,
  fixSuggestions?: boolean,
): Diagnostic | null {
  const { module } = component;
  const moduleStart = offset(starts, message.line, message.column);
  const moduleEnd =
    message.endLine != null && message.endColumn != null
      ? offset(starts, message.endLine, message.endColumn)
      : moduleStart;
  const start = toSource(module, moduleStart);
  // A problem in the generated part, such as an unused `eslint-disable`.
  if (start == null) return null;
  const end = toSource(module, moduleEnd) ?? start;
  // Only a fix that stays inside one script or one expression.
  const mapFix = (change: {
    range: [number, number];
    text: string;
  }): Fix | undefined => {
    const [a, b] = change.range;
    const fixStart = toSource(module, a);
    const fixEnd = toSource(module, b);
    return fixStart != null && fixEnd != null && fixEnd - fixStart === b - a
      ? { start: fixStart, end: fixEnd, text: change.text }
      : undefined;
  };
  let fix = message.fix ? mapFix(message.fix) : undefined;
  const suggestions = (message.suggestions ?? []).flatMap((s) => {
    const mapped = mapFix(s.fix);
    return mapped
      ? [
          {
            message: s.desc ?? s.message ?? s.messageId ?? "",
            fix: mapped,
          },
        ]
      : [];
  });
  // `--fix-suggestions`, as `bun lint` applies a rule's first suggestion.
  if (!fix && fixSuggestions) fix = suggestions[0]?.fix;
  return {
    file: component.file,
    rule: message.ruleId,
    severity: message.severity === 2 ? "error" : "warn",
    message: message.message,
    start,
    end: Math.max(end, start),
    ...(fix && { fix }),
    ...(suggestions.length > 0 && { suggestions }),
  };
}

// `bun lint` reports `@typescript-eslint/…`, and accepts `typescript/…`
// and `eslint/…` in a config, so the same rule must match by any name.
const PREFIX = /^(?:@typescript-eslint|typescript|eslint)\//;
const RULE = (id: string | null): string => (id ?? "").replace(PREFIX, "");

// The props, events and slots of a TypeScript component, which
// Svelte reads.
const SVELTE_TYPES = new Set(["$$Props", "$$Events", "$$Slots"]);

/**
 * Problems in JavaScript that are how Svelte works, so the rules that
 * report them can stay on for components and still catch the rest:
 *
 * - `no-self-assign`: `items = items` tells a legacy component that
 *   `items` changed, for a top-level variable of its `<script>`. Anywhere
 *   else, and in runes mode, it does nothing.
 * - `no-unused-labels`: a top-level `$:` is a reactive statement. Inside
 *   a function it's a label nothing uses.
 * - `no-undef-init`: `export let size = undefined` declares an optional prop.
 * - `prefer-const`: props from `$props()` and `$derived` values are
 *   declared with `let`, as Svelte's docs do.
 * - `no-unused-vars`: `$$Props`, `$$Events` and `$$Slots` type the
 *   component.
 * - `bun/no-side-effects-on-import`: an instance script runs for each
 *   component a parent creates, not when its module is imported, so a
 *   top-level `$effect` or `onMount` there is how Svelte works. In a
 *   module script the import really is the run, and it stands.
 * - the `no-unsafe-*` family and `restrict-plus-operands`: a name the
 *   markup declares, a store, or a declarator a rune initializes
 *   reaches the module without the type Svelte knows, so the checker
 *   reads it as `any`. The report starts at that name or pattern.
 */
const TYPE_AWARE_ANY = new Set([
  "no-unsafe-assignment",
  "no-unsafe-argument",
  "no-unsafe-call",
  "no-unsafe-member-access",
  "no-unsafe-return",
  "no-unsafe-enum-comparison",
  "no-unsafe-unary-minus",
  "restrict-plus-operands",
]);

export function isSvelteIdiom(
  component: Component,
  diagnostic: Diagnostic,
): boolean {
  const { facts } = component.module;
  const { start } = diagnostic;
  const rule = RULE(diagnostic.rule);
  switch (rule) {
    case "no-self-assign":
      return !facts.runes && facts.instance.includes(start);
    case "no-unused-labels":
      return (
        !facts.runes &&
        facts.labels.some(([from, to]) => from <= start && start <= to)
      );
    case "no-undef-init":
      return !facts.runes && facts.props.includes(start);
    case "prefer-const":
      return facts.letRunes.includes(start);
    case "no-unused-vars":
      return SVELTE_TYPES.has(component.source.slice(start, diagnostic.end));
    case "bun/no-side-effects-on-import":
      return (
        facts.instanceScript != null &&
        facts.instanceScript[0] <= start &&
        start <= facts.instanceScript[1]
      );
    default:
      return (
        TYPE_AWARE_ANY.has(rule) &&
        (facts.markupRefs.includes(start) || facts.runeInits.includes(start))
      );
  }
}
