import { ParseError } from "svelte-ast";
import { a11yWarnings } from "svelte-ast/a11y";
import { markupVisitorKeys, walk } from "svelte-ast/walk";
import { compilerWarnings as portedWarnings } from "svelte-ast/warnings";

import type { Diagnostic } from "./diagnostic.ts";
import { emit, type Facts, facts, type Segment } from "./emit.ts";
import { lintTemplate, templateRules } from "./template-rules.ts";

export interface Job {
  file: string;
  source: string;
  /**
   * Whether `analyze` gives the compiler's other warnings too, from
   * svelte-ast's port of Svelte 5's, without compiling.
   */
  compiler?: boolean;
}

/**
 * What svelte-lint learns about a component, as plain data, so its AST
 * can go.
 */
export interface Analysis {
  file: string;
  /** The module for `bun lint`; absent after a syntax error. */
  module?: {
    code: string;
    typescript: boolean;
    scripts: [number, number][];
    segments: Segment[];
    facts: Facts;
  };
  /**
   * Every template rule's problems, as errors; the main thread applies
   * the config.
   */
  template: Diagnostic[];
  /**
   * The Svelte compiler's a11y warnings, from svelte-ast's port of
   * its checks.
   */
  a11y: CompilerWarning[];
  /**
   * The compiler's other warnings, from svelte-ast's port, when the job asks
   * for them.
   */
  compiler?: CompilerWarning[];
  syntax?: Diagnostic;
}

export interface CompilerWarning {
  code: string;
  message: string;
  start: number;
  end: number;
}

const ALL_RULES = Object.fromEntries(
  Object.keys(templateRules).map((name) => [name, "error" as const]),
);

/**
 * Parses `source` with its CSS and comments when the compiler's warnings
 * need them, and with its CSS alone when it has a `<style>` for the
 * style rules to read. If its CSS doesn't parse, as `<style
 * lang="scss">` doesn't, Svelte fails to compile it too, so it has no
 * such warnings, and the rest is linted as without them.
 */
function emitFor(
  source: string,
  compiler: boolean,
): { emitted: ReturnType<typeof emit>; full: boolean } {
  if (compiler) {
    try {
      return { emitted: emit(source, true), full: true };
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
    }
  }
  if (source.includes("<style")) {
    try {
      return { emitted: emit(source, { css: true }), full: false };
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
    }
  }
  return { emitted: emit(source), full: false };
}

/**
 * Turns a component into its module and runs the template rules. The AST
 * stays here.
 */
export function analyze({ file, source, compiler = false }: Job): Analysis {
  let emitted: ReturnType<typeof emit>;
  let full: boolean;
  try {
    ({ emitted, full } = emitFor(source, compiler));
  } catch (error) {
    if (!(error instanceof ParseError)) throw error;
    const [start, end] = error.position ?? [0, 0];
    return {
      file,
      template: [],
      a11y: [],
      syntax: {
        file,
        rule: null,
        severity: "error",
        message: error.reason,
        start,
        end,
      },
    };
  }
  const found = warnings(emitted, { compiler, full, source, file });
  return {
    file,
    module: {
      code: emitted.code,
      typescript: emitted.typescript,
      scripts: emitted.scripts,
      segments: emitted.segments,
      facts: facts(emitted),
    },
    template: [
      ...lintTemplate(file, source, emitted, ALL_RULES),
      ...found.unused,
    ],
    a11y: found.a11y,
    ...(found.compiler && { compiler: found.compiler }),
  };
}

// One walk of the markup gives both lists when the compiler's warnings
// are wanted, so they come from one call. None when the CSS didn't parse,
// as Svelte fails to compile it too. On the AST `parse` returned, which
// records two of them. No `customElement`, since svelte-lint has no such
// option and `<svelte:options customElement>` counts without it.
function warnings(
  emitted: ReturnType<typeof emit>,
  {
    compiler,
    full,
    source,
    file,
  }: { compiler: boolean; full: boolean; source: string; file: string },
): {
  a11y: CompilerWarning[];
  compiler?: CompilerWarning[];
  unused: Diagnostic[];
} {
  if (!compiler || !full) {
    return {
      a11y: a11yWarnings(emitted.ast, { runes: emitted.runes }),
      ...(compiler && { compiler: [] }),
      unused: [],
    };
  }
  const all = portedWarnings(emitted.ast, {
    source,
    filename: file,
    runes: emitted.runes,
    a11y: true,
  });
  return {
    a11y: all.filter((w) => w.code.startsWith("a11y_")),
    compiler: all.filter((w) => !w.code.startsWith("a11y_")),
    unused: unusedIgnores(emitted, all, source, file),
  };
}

// A legacy spelling must match the warning it silences, so the codes
// Svelte 5 renamed besides `-` to `_` are listed here.
const RENAMED: Record<string, string> = {
  "non-top-level-reactive-declaration":
    "reactive_declaration_invalid_placement",
  "module-script-reactive-declaration": "reactive_declaration_module_script",
  "empty-block": "block_empty",
  "avoid-is": "attribute_avoid_is",
  "invalid-html-attribute": "attribute_invalid_property_name",
  "a11y-structure": "a11y_figcaption_parent",
  "illegal-attribute-character": "attribute_illegal_colon",
  "invalid-rest-eachblock-binding": "bind_invalid_each_rest",
  "unused-export-let": "export_let_unused",
};

// Every warning code Svelte 5 warns with starts with one of these, so a
// legacy comment's other words are prose, not codes.
const CODE_PREFIXES = [
  "a11y_",
  "action_",
  "attribute_",
  "await_",
  "bidirectional_",
  "bind_",
  "binding_",
  "block_",
  "class_",
  "component_",
  "const_",
  "css_",
  "custom_",
  "debug_",
  "element_",
  "event_",
  "export_",
  "hydration_",
  "legacy_",
  "let_",
  "node_",
  "non_",
  "options_",
  "ownership_",
  "perf_",
  "reactive_",
  "script_",
  "slot_",
  "slots_",
  "state_",
  "store_",
  "svelte_",
  "unknown_",
];

// Warnings `parse` records on its AST, which a copy of the AST loses:
// a code naming one of these can't be told from unused here.
const RECORDED = new Set([
  "element_implicitly_closed",
  "svelte_element_invalid_this",
]);

interface IgnoreToken {
  text: string;
  start: number;
  end: number;
  used: boolean;
}

const matchesCode = (token: string, code: string, runes: boolean): boolean =>
  token === code ||
  (!runes &&
    (RENAMED[token] === code ||
      token === code.replaceAll("_", "-") ||
      token.replaceAll("-", "_") === code));

function stripComments(node: unknown): void {
  if (Array.isArray(node)) {
    for (let i = node.length - 1; i >= 0; i--) {
      const child: unknown = node[i];
      if (
        typeof child === "object" &&
        child !== null &&
        Reflect.get(child, "type") === "Comment"
      )
        node.splice(i, 1);
      else stripComments(child);
    }
  } else if (typeof node === "object" && node !== null) {
    for (const child of Object.values(node)) stripComments(child);
  }
}

// The ported warnings apply `svelte-ignore` comments internally, so
// the silenced ones are only visible by diffing against a copy of the
// AST without its comments. In runes mode a code Svelte does not
// recognize already has Svelte's own warning, so it is not twice.
function unusedIgnores(
  emitted: ReturnType<typeof emit>,
  kept: CompilerWarning[],
  source: string,
  file: string,
): Diagnostic[] {
  if (!source.includes("svelte-ignore")) return [];
  const { runes } = emitted;
  const comments: { end: number; tokens: IgnoreToken[] }[] = [];
  walk(
    emitted.ast.fragment,
    {
      enter(node) {
        if (node.type !== "Comment") return;
        const data = node.data;
        const head = /^\s*svelte-ignore\s/.exec(data);
        if (!head) return;
        const rest = data.slice(head[0].length);
        const base = node.start + 4 + head[0].length;
        const tokens: IgnoreToken[] = [];
        if (runes) {
          for (const found of rest.matchAll(/([\w$-]+)(,)?/g)) {
            const text = found[1] ?? "";
            tokens.push({
              text,
              start: base + found.index,
              end: base + found.index + text.length,
              used: false,
            });
            if (!found[2]) break;
          }
        } else {
          for (const found of rest.matchAll(/[\w$-]+/g)) {
            tokens.push({
              text: found[0],
              start: base + found.index,
              end: base + found.index + found[0].length,
              used: false,
            });
          }
        }
        if (tokens.length > 0) comments.push({ end: node.end, tokens });
      },
    },
    markupVisitorKeys,
  );
  if (comments.length === 0) return [];

  // Only the fragment is cloned, and only its comments stripped: the
  // scripts and style are read-only to the warnings port.
  const clone = {
    ...emitted.ast,
    fragment: structuredClone(emitted.ast.fragment),
  };
  stripComments(clone.fragment);
  const every = portedWarnings(clone, {
    source,
    filename: file,
    runes,
    a11y: true,
  });
  const remaining = new Map<string, number>();
  for (const warning of kept) {
    const key = `${warning.code}\0${warning.start}\0${warning.end}`;
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  for (const warning of every) {
    const key = `${warning.code}\0${warning.start}\0${warning.end}`;
    const left = remaining.get(key) ?? 0;
    if (left > 0) {
      remaining.set(key, left - 1);
      continue;
    }
    // So each silenced warning credits the nearest comment above it
    // naming its code, not a farther one governing other nodes.
    let best: IgnoreToken | undefined;
    let bestEnd = -1;
    for (const comment of comments) {
      if (comment.end > warning.start || comment.end <= bestEnd) continue;
      const token = comment.tokens.find((t) =>
        matchesCode(t.text, warning.code, runes),
      );
      if (token) {
        best = token;
        bestEnd = comment.end;
      }
    }
    if (best) best.used = true;
  }

  const unknown = kept.filter((w) => w.code === "unknown_code");
  const diagnostics: Diagnostic[] = [];
  for (const comment of comments) {
    for (const token of comment.tokens) {
      if (token.used) continue;
      if ([...RECORDED].some((code) => matchesCode(token.text, code, runes)))
        continue;
      if (runes) {
        if (!token.text.includes("_")) continue;
        if (unknown.some((w) => w.start <= token.start && token.end <= w.end))
          continue;
      } else {
        const renamed = RENAMED[token.text] ?? token.text.replaceAll("-", "_");
        if (!CODE_PREFIXES.some((prefix) => renamed.startsWith(prefix)))
          continue;
      }
      diagnostics.push({
        file,
        rule: "svelte/no-unused-svelte-ignore",
        severity: "error",
        message: `\`svelte-ignore\` code \`${token.text}\` silences no warning.`,
        start: token.start,
        end: token.end,
      });
    }
  }
  return diagnostics;
}
