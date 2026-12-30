import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

import type { SvelteLintErrorCode, SvelteLintErrorKind } from "./types.ts";

export type Severity = "error" | "warn" | "off";

// The codes of the warnings Svelte 5 gives, which `rules` can name one by
// one. A new Svelte's are added by hand, and a test fails until they are.
export const COMPILER_CODES: readonly string[] = [
  "a11y_accesskey",
  "a11y_aria_activedescendant_has_tabindex",
  "a11y_aria_attributes",
  "a11y_autocomplete_valid",
  "a11y_autofocus",
  "a11y_autoplay",
  "a11y_click_events_have_key_events",
  "a11y_consider_explicit_label",
  "a11y_distracting_elements",
  "a11y_figcaption_index",
  "a11y_figcaption_parent",
  "a11y_hidden",
  "a11y_img_redundant_alt",
  "a11y_incorrect_aria_attribute_type",
  "a11y_incorrect_aria_attribute_type_boolean",
  "a11y_incorrect_aria_attribute_type_id",
  "a11y_incorrect_aria_attribute_type_idlist",
  "a11y_incorrect_aria_attribute_type_integer",
  "a11y_incorrect_aria_attribute_type_token",
  "a11y_incorrect_aria_attribute_type_tokenlist",
  "a11y_incorrect_aria_attribute_type_tristate",
  "a11y_interactive_supports_focus",
  "a11y_invalid_attribute",
  "a11y_label_has_associated_control",
  "a11y_media_has_caption",
  "a11y_misplaced_role",
  "a11y_misplaced_scope",
  "a11y_missing_attribute",
  "a11y_missing_content",
  "a11y_mouse_events_have_key_events",
  "a11y_no_abstract_role",
  "a11y_no_interactive_element_to_noninteractive_role",
  "a11y_no_noninteractive_element_interactions",
  "a11y_no_noninteractive_element_to_interactive_role",
  "a11y_no_noninteractive_tabindex",
  "a11y_no_redundant_roles",
  "a11y_no_static_element_interactions",
  "a11y_positive_tabindex",
  "a11y_role_has_required_aria_props",
  "a11y_role_supports_aria_props",
  "a11y_role_supports_aria_props_implicit",
  "a11y_unknown_aria_attribute",
  "a11y_unknown_role",
  "action_deprecated",
  "attribute_avoid_is",
  "attribute_global_event_reference",
  "attribute_illegal_colon",
  "attribute_invalid_property_name",
  "attribute_quoted",
  "await_block_deprecated",
  "bidirectional_control_characters",
  "bind_invalid_each_rest",
  "block_empty",
  "class_directive_deprecated",
  "component_name_lowercase",
  "const_tag_deprecated",
  "css_unused_selector",
  "custom_element_props_identifier",
  "debug_tag_deprecated",
  "element_implicitly_closed",
  "element_invalid_self_closing_tag",
  "event_directive_deprecated",
  "export_let_unused",
  "legacy_code",
  "legacy_component_creation",
  "legacy_mode_deprecated",
  "let_directive_deprecated",
  "node_invalid_placement_ssr",
  "non_reactive_update",
  "options_deprecated_accessors",
  "options_deprecated_component_api",
  "options_deprecated_immutable",
  "options_missing_custom_element",
  "options_removed_enable_sourcemap",
  "options_removed_hydratable",
  "options_removed_loop_guard_timeout",
  "options_renamed_ssr_dom",
  "perf_avoid_inline_class",
  "perf_avoid_nested_class",
  "reactive_declaration_invalid_placement",
  "reactive_declaration_module_script_dependency",
  "script_context_deprecated",
  "script_unknown_attribute",
  "slot_attribute_deprecated",
  "slot_element_deprecated",
  "slots_deprecated",
  "state_referenced_locally",
  "store_rune_conflict",
  "svelte_component_deprecated",
  "svelte_element_invalid_this",
  "svelte_fragment_deprecated",
  "svelte_self_deprecated",
  "unknown_code",
];

// The error class lives here, since the API and the rules load this
// module already: a module of its own would add one to each start.
// types.ts, the package's index.d.ts, declares it and its codes.

const KINDS: Record<SvelteLintErrorCode, SvelteLintErrorKind> = {
  SL_PATH_NOT_FOUND: "usage",
  SL_PATH_OUTSIDE_PROJECT: "usage",
  SL_NO_COMPONENTS: "usage",
  SL_PATH_IGNORED: "usage",
  SL_BAD_RULE: "usage",
  SL_UNKNOWN_RULE: "usage",
  SL_GIT_NOT_REPO: "git",
  SL_GIT_NO_DEFAULT_BRANCH: "git",
  SL_GIT_NO_MERGE_BASE: "git",
  SL_BUN_LINT_FAILED: "environment",
  SL_INTERNAL: "other",
};

/**
 * An error svelte-lint names: its `code` says which failure, its `kind`
 * what to do.
 */
export class SvelteLintError extends Error {
  readonly code: SvelteLintErrorCode;
  readonly kind: SvelteLintErrorKind;
  constructor(
    code: SvelteLintErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.code = code;
    this.kind = KINDS[code];
  }
}

type Toml = Record<string, unknown>;

// Parsed TOML and JSON are checked, not cast, so a malformed file reads
// as empty instead of failing later.
export function isTable(value: unknown): value is Toml {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function tableOf(value: unknown): Toml {
  return isTable(value) ? value : {};
}

// The tables in a list, such as `overrides`; anything else is dropped.
function tablesOf(value: unknown): Toml[] {
  return Array.isArray(value) ? value.filter(isTable) : [];
}

interface Override {
  files: string[];
  excludeFiles?: string[];
  rules: Record<string, Severity>;
}

/**
 * The `[svelte-lint]` table: the template rules, which `bun lint`
 * doesn't know.
 */
interface TemplateConfig {
  rules: Record<string, Severity>;
  overrides: Override[];
  ignorePatterns: string[];
  /** Severities a run sets with `--rule`, over the overrides. */
  forced?: Record<string, Severity>;
}

function asArray(value: unknown): string[] {
  if (value == null) return [];
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

function severity(value: unknown): Severity {
  const level: unknown = Array.isArray(value) ? value[0] : value;
  if (level === 2 || level === "error") return "error";
  if (level === 1 || level === "warn") return "warn";
  return "off";
}

/**
 * The project's root: the nearest folder with a `bunfig.toml`, from `cwd`
 * up, as `bun lint` finds its config; `cwd` if there's none.
 */
export function findRoot(cwd: string): string {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "bunfig.toml"))) return dir;
    if (dirname(dir) === dir) return cwd;
  }
}

export function readBunfig(root: string): Toml {
  const path = join(root, "bunfig.toml");
  return existsSync(path)
    ? tableOf(Bun.TOML.parse(readFileSync(path, "utf8")))
    : {};
}

// Globs first, so a rule named in the same table wins over them.
function severities(
  table: Toml,
  known: readonly string[],
): Record<string, Severity> {
  const rules: Record<string, Severity> = {};
  const names = Object.keys(table);
  for (const name of names.filter((n) => n.includes("*"))) {
    const glob = new Bun.Glob(name);
    for (const rule of known)
      if (glob.match(rule)) rules[rule] = severity(table[name]);
  }
  for (const name of names)
    if (!name.includes("*")) rules[name] = severity(table[name]);
  return rules;
}

export function templateConfig(
  bunfig: Toml,
  defaults: Record<string, Severity>,
): TemplateConfig {
  const table = tableOf(bunfig["svelte-lint"]);
  const known = [
    ...Object.keys(defaults),
    ...COMPILER_CODES.map((code) => `svelte/${code}`),
  ];
  const rules = { ...defaults, ...severities(tableOf(table.rules), known) };
  const overrides = tablesOf(table.overrides).map((o) => ({
    files: asArray(o.files),
    excludeFiles: asArray(o.excludeFiles),
    rules: severities(tableOf(o.rules), known),
  }));
  return { rules, overrides, ignorePatterns: asArray(table.ignorePatterns) };
}

/**
 * The severity of each template rule for `file`, after the overrides that
 * match it.
 */
export function rulesFor(
  config: TemplateConfig,
  file: string,
): Record<string, Severity> {
  const rules = { ...config.rules };
  for (const override of config.overrides) {
    if (
      !matches(override.files, file) ||
      matches(override.excludeFiles ?? [], file)
    )
      continue;
    Object.assign(rules, override.rules);
  }
  return { ...rules, ...config.forced };
}

export function codeSeverity(
  rules: Readonly<Record<string, Severity>>,
  code: string,
): Severity {
  const group = code.startsWith("a11y_") ? "svelte/a11y" : "svelte/compiler";
  return rules[`svelte/${code}`] ?? rules[group] ?? "off";
}

// The typescript-eslint rules that need types. A new one of Bun's is
// added by hand, and a test fails until it is.
export const TYPE_AWARE_RULES: ReadonlySet<string> = new Set([
  "await-thenable",
  "consistent-return",
  "consistent-type-exports",
  "dot-notation",
  "no-array-delete",
  "no-base-to-string",
  "no-confusing-void-expression",
  "no-deprecated",
  "no-duplicate-type-constituents",
  "no-floating-promises",
  "no-for-in-array",
  "no-generated-empty-object-type",
  "no-implied-eval",
  "no-meaningless-void-operator",
  "no-misused-promises",
  "no-misused-spread",
  "no-mixed-enums",
  "no-redundant-type-constituents",
  "no-unnecessary-boolean-literal-compare",
  "no-unnecessary-condition",
  "no-unnecessary-qualifier",
  "no-unnecessary-template-expression",
  "no-unnecessary-type-arguments",
  "no-unnecessary-type-assertion",
  "no-unnecessary-type-conversion",
  "no-unnecessary-type-parameters",
  "no-unsafe-argument",
  "no-unsafe-assignment",
  "no-unsafe-call",
  "no-unsafe-enum-assignment",
  "no-unsafe-enum-comparison",
  "no-unsafe-member-access",
  "no-unsafe-return",
  "no-unsafe-type-assertion",
  "no-unsafe-unary-minus",
  "no-useless-default-assignment",
  "non-nullable-type-assertion-style",
  "only-throw-error",
  "prefer-destructuring",
  "prefer-find",
  "prefer-includes",
  "prefer-nullish-coalescing",
  "prefer-optional-chain",
  "prefer-promise-reject-errors",
  "prefer-readonly",
  "prefer-readonly-parameter-types",
  "prefer-reduce-type-parameter",
  "prefer-regexp-exec",
  "prefer-return-this-type",
  "prefer-string-starts-ends-with",
  "promise-function-async",
  "related-getter-setter-pairs",
  "require-array-sort-compare",
  "require-await",
  "restrict-plus-operands",
  "restrict-template-expressions",
  "return-await",
  "strict-boolean-expressions",
  "strict-void-return",
  "switch-exhaustiveness-check",
  "unbound-method",
  "use-unknown-in-catch-callback-variable",
]);
const TYPESCRIPT = /^(?:@typescript-eslint|typescript-eslint|typescript)\//;

// Whether a rule `bun lint` runs reads more than the component it
// reports on, so a change to another file can add or fix a problem: an
// `import/` rule, one that needs types, or a category, which can hold
// either. `forced` is `--rule`'s values.
export function readsOtherFiles(
  bunfig: Toml,
  forced: readonly string[],
  typeAware: boolean | undefined,
): boolean {
  const lint = tableOf(bunfig.lint);
  if (typeAware ?? (lint.typeAware === true || lint.typeCheck === true))
    return true;
  if (
    Object.values(tableOf(lint.categories)).some((v) => severity(v) !== "off")
  )
    return true;
  const reads = (name: string, level: Severity) =>
    level !== "off" &&
    (name.startsWith("import/") ||
      (typeAware !== false &&
        TYPESCRIPT.test(name) &&
        TYPE_AWARE_RULES.has(name.replace(TYPESCRIPT, ""))));
  return (
    [lint, ...tablesOf(lint.overrides)].some((table) =>
      Object.entries(tableOf(table.rules)).some(([name, value]) =>
        reads(name, severity(value)),
      ),
    ) ||
    forced.some((value) => {
      const [, name = "", setting = ""] = RULE.exec(value) ?? [];
      const level = LEVEL.exec(setting)?.[1];
      return reads(name, level === "off" || level === "0" ? "off" : "error");
    })
  );
}

const RULE = /^\s*([^:\s]+)\s*:\s*(.+?)\s*$/;
const LEVEL = /^\[?\s*(error|warn|off|0|1|2)\b/;

// `--rule` values (`name: severity`, as `bun lint` takes them) split into
// the template rules' severities, which svelte-lint applies itself, and
// the rest, which go to `bun lint`. `known` names the template rules; a
// `svelte/` name that is neither one nor a warning's code throws, as does
// a value without a severity.
export function splitRules(
  values: readonly string[],
  known: readonly string[],
): { template: Record<string, Severity>; script: string[] } {
  const template: Record<string, Severity> = {};
  const script: string[] = [];
  for (const value of values) {
    const match = RULE.exec(value);
    const name = match?.[1];
    const setting = match?.[2];
    if (!name || !setting) {
      throw new SvelteLintError(
        "SL_BAD_RULE",
        `--rule takes "name: severity", as bun lint does, not ${JSON.stringify(value)}`,
      );
    }
    if (!name.startsWith("svelte/")) {
      script.push(value);
      continue;
    }
    if (
      !known.includes(name) &&
      !COMPILER_CODES.includes(name.slice("svelte/".length))
    ) {
      throw new SvelteLintError(
        "SL_UNKNOWN_RULE",
        `--rule names ${name}, which isn't a svelte-lint rule or a Svelte warning's code: ${known.join(", ")}`,
      );
    }
    const level = LEVEL.exec(setting)?.[1];
    if (level === undefined) {
      throw new SvelteLintError(
        "SL_BAD_RULE",
        `--rule ${name} takes error, warn or off, not ${JSON.stringify(setting)}`,
      );
    }
    template[name] = severity(
      Number.isNaN(Number(level)) ? level : Number(level),
    );
  }
  return { template, script };
}

const globs = new Map<string, InstanceType<typeof Bun.Glob>>();

function matches(patterns: string[], file: string): boolean {
  return patterns.some((pattern) => {
    let glob = globs.get(pattern);
    if (!glob) {
      // A pattern without a slash matches the file name in any directory.
      glob = new Bun.Glob(pattern.includes("/") ? pattern : `**/${pattern}`);
      globs.set(pattern, glob);
    }
    return glob.match(file);
  });
}

interface IgnorePattern {
  glob: InstanceType<typeof Bun.Glob>;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
}

/**
 * A test for the paths `[lint]`'s `ignorePatterns` skip, read as
 * `bun lint` reads them, like a `.gitignore`: a pattern without a slash
 * matches a file or folder name at any depth, one with a slash matches
 * from the root, a trailing slash matches folders only, a later `!pattern`
 * keeps what an earlier one skipped, and nothing in a skipped folder
 * is kept.
 */
export function lintIgnores(bunfig: Toml): (file: string) => boolean {
  const patterns = asArray(tableOf(bunfig.lint).ignorePatterns);
  const parsed: IgnorePattern[] = patterns.map((raw) => {
    let pattern = raw;
    const negated = pattern.startsWith("!");
    if (negated) pattern = pattern.slice(1);
    const dirOnly = pattern.endsWith("/");
    if (dirOnly) pattern = pattern.slice(0, -1);
    const anchored = pattern.includes("/");
    if (pattern.startsWith("/")) pattern = pattern.slice(1);
    return { glob: new Bun.Glob(pattern), negated, dirOnly, anchored };
  });
  if (parsed.length === 0) return () => false;
  const skips = (path: string, isDir: boolean) => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    // The last pattern that matches decides.
    const last = parsed.findLast(
      (p) => (isDir || !p.dirOnly) && p.glob.match(p.anchored ? path : name),
    );
    return last !== undefined && !last.negated;
  };
  return (file) => {
    for (let i = file.indexOf("/"); i !== -1; i = file.indexOf("/", i + 1)) {
      if (skips(file.slice(0, i), true)) return true;
    }
    return skips(file, false);
  };
}

/**
 * Patterns that name `.svelte` files, for the modules that stand in for
 * them: `src/**\/*.svelte` also matches `src/A.svelte.js`
 * and `src/B.svelte.ts`.
 */
function forModules(patterns: string[]): string[] {
  return patterns.flatMap((pattern) =>
    pattern.endsWith(".svelte")
      ? [`${pattern}.js`, `${pattern}.ts`]
      : [pattern],
  );
}

/**
 * `[lint]` from `bunfig.toml`, as a `bunfig.toml` for the directory of
 * modules: the same rules, plugins resolved from the project, and
 * overrides that match the modules as they matched the components.
 */
// The keys that decide how svelte-lint reports, not how `bun lint` lints.
const REPORTING = new Set([
  "maxWarnings",
  "denyWarnings",
  "format",
  "overrides",
]);

export function moduleBunfig(bunfig: Toml, root: string): string {
  const lint = Object.fromEntries(
    Object.entries(tableOf(bunfig.lint)).filter(([key]) => !REPORTING.has(key)),
  );
  if (lint.plugins) {
    lint.plugins = asArray(lint.plugins).map((p) =>
      p.startsWith(".") && !isAbsolute(p) ? join(root, p) : p,
    );
  }
  if (lint.ignorePatterns)
    lint.ignorePatterns = forModules(asArray(lint.ignorePatterns));
  const overrides = tablesOf(tableOf(bunfig.lint).overrides).map((o) => ({
    ...o,
    files: forModules(asArray(o.files)),
    ...(o.excludeFiles
      ? { excludeFiles: forModules(asArray(o.excludeFiles)) }
      : {}),
  }));

  let toml = "[lint]\n";
  const tables: [string, Toml][] = [];
  for (const [key, value] of Object.entries(lint)) {
    if (isTable(value)) {
      tables.push([key, value]);
    } else {
      toml += `${key} = ${tomlValue(value)}\n`;
    }
  }
  for (const [key, value] of tables) {
    toml += `\n[lint.${key}]\n`;
    for (const [k, v] of Object.entries(value))
      toml += `${JSON.stringify(k)} = ${tomlValue(v)}\n`;
  }
  for (const override of overrides) {
    toml += "\n[[lint.overrides]]\n";
    for (const [k, v] of Object.entries(override))
      toml += `${k} = ${tomlValue(v)}\n`;
  }
  return toml;
}

function tomlValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).map(
      ([k, v]) => `${JSON.stringify(k)} = ${tomlValue(v)}`,
    );
    return `{ ${entries.join(", ")} }`;
  }
  throw new SvelteLintError(
    "SL_INTERNAL",
    `Can't write ${String(value)} to TOML`,
  );
}
