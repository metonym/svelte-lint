import {
  analyzeScopes,
  type AST,
  type Identifier,
  isRunesMode,
  parse,
} from "svelte-ast";
import { forEachChild, SKIP, walk } from "svelte-ast/walk";

type Scopes = ReturnType<typeof analyzeScopes>;
type Node = AST.SvelteNode;
// Spans are checked, since svelte-ast's node union has members without.
type Spanned = Node & { start: number; end: number };

const hasSpan = (node: Node): node is Spanned =>
  "start" in node &&
  typeof node.start === "number" &&
  "end" in node &&
  typeof node.end === "number";

/**
 * A markup expression copied into the module, at `module` instead
 * of `source`.
 */
export interface Segment {
  module: number;
  source: number;
  length: number;
}

/**
 * A component as a JavaScript or TypeScript module that `bun lint`
 * can read.
 *
 * Its `<script>`s keep their offsets: everything around them is blanked
 * to spaces, line breaks kept, so a problem in a script is at the same
 * line and column in the component. What the markup and Svelte do to the
 * scripts' names follows: which ones the markup reads and writes, that a
 * parent writes the props, that `$count` reads `count`, and the names
 * Svelte declares, such as `$:` targets and runes. That part sits in
 * `eslint-disable` comments. The markup's expressions come last, each in
 * a `Segment`, so only the scripts and the expressions are linted.
 */
export interface Emitted {
  code: string;
  typescript: boolean;
  /** Script ranges, `[start, end)`, the same in the module and the component. */
  scripts: [number, number][];
  segments: Segment[];
  ast: AST.Root;
  scopes: Scopes;
  runes: boolean;
  /** The declarators of the markup's `{let}` and `{const}` tags. */
  tags: ReadonlySet<Node>;
}

/**
 * What `isSvelteIdiom` needs to know about a component, as offsets, so
 * its AST can go once the module is written.
 */
export interface Facts {
  runes: boolean;
  /** Identifiers that declare or use a top-level variable of `<script>`. */
  instance: number[];
  /** Identifiers that declare a prop. */
  props: number[];
  /** Identifiers declared from `$props()` or `$derived`. */
  letRunes: number[];
  /** Each top-level `$:` label, `[start, end]`. */
  labels: [number, number][];
  /** The instance script's content range, if it has one. */
  instanceScript: [number, number] | null;
  /**
   * References to names the markup declares (an each item, an await
   * value) and to stores (`$count`): the module types them without
   * what Svelte knows, so type-aware rules report them as `any`.
   */
  markupRefs: number[];
  /**
   * The pattern of each declarator initialized by a rune call, such as
   * `let { count }: Props = $props()`: where Svelte's own rune
   * declarations duplicate the module's stubs, the checker reads the
   * call as `any` whatever the annotation says.
   */
  runeInits: number[];
}

const PROPS_OR_DERIVED = /^\$(props|derived)\b/;

export function facts(emitted: Emitted): Facts {
  const { scopes } = emitted;
  const result: Facts = {
    runes: emitted.runes,
    instance: [],
    props: [],
    letRunes: [],
    labels: [],
    instanceScript: null,
    markupRefs: [],
    runeInits: [],
  };
  for (const binding of scopes.instance.declarations.values()) {
    if (binding.node) result.instance.push(binding.node.start);
    for (const reference of binding.references)
      result.instance.push(reference.node.start);
    if (binding.prop && binding.node) result.props.push(binding.node.start);
    if (binding.node && PROPS_OR_DERIVED.test(binding.rune ?? "")) {
      result.letRunes.push(binding.node.start);
    }
  }
  for (const statement of emitted.ast.instance?.content.body ?? []) {
    if (statement.type === "LabeledStatement" && statement.label.name === "$") {
      result.labels.push([statement.start, statement.label.end]);
    }
  }
  const instance = emitted.ast.instance?.content;
  result.instanceScript = instance ? [instance.start, instance.end] : null;
  walk(emitted.ast.fragment, {
    enter(node) {
      if (node.type !== "Identifier") return;
      const binding = scopes.bindingOf(node);
      if (binding && isMarkupName(binding, emitted.tags))
        result.markupRefs.push(node.start);
    },
  });
  for (const scope of [scopes.instance, scopes.module]) {
    if (!scope) continue;
    for (const binding of scope.declarations.values()) {
      for (const reference of binding.references) {
        if (reference.store) result.markupRefs.push(reference.node.start);
      }
    }
  }
  for (const script of [emitted.ast.instance, emitted.ast.module]) {
    if (!script) continue;
    walk(script.content, {
      enter(node) {
        if (node.type !== "VariableDeclarator" || !node.init) return;
        if (isRuneCall(node.init)) result.runeInits.push(node.id.start);
      },
    });
  }
  return result;
}

const RUNE_INITS = new Set(["$props", "$state", "$derived", "$bindable"]);

// Only a call whose return initializes a variable: `$effect` registers
// a callback, so it initializes nothing.
function isRuneCall(node: AST.SvelteNode): boolean {
  if (node.type !== "CallExpression") return false;
  const { callee } = node;
  if (callee.type === "Identifier") return RUNE_INITS.has(callee.name);
  return (
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.object.name === "$derived" &&
    callee.property.type === "Identifier" &&
    callee.property.name === "by"
  );
}

const DECLARED_BY_SVELTE = [
  "$$props",
  "$$restProps",
  "$$slots",
  "$state",
  "$derived",
  "$effect",
  "$props",
  "$bindable",
  "$inspect",
  "$host",
];

// The runes as TypeScript declarations, for a TypeScript component's
// module: enough of each signature for the rules that read types.
const RUNE_STUBS: Record<string, string> = {
  $$props: "declare const $$props: Record<string, unknown>;",
  $$restProps: "declare const $$restProps: Record<string, unknown>;",
  $$slots: "declare const $$slots: Record<string, unknown>;",
  $state: "declare const $state: <T>(initial: T) => T;",
  $derived:
    "declare const $derived: (<T>(value: T) => T) & { by: <T>(fn: () => T) => T };",
  $effect:
    "declare const $effect: ((fn: () => void | (() => void)) => void) & { pre: (fn: () => void | (() => void)) => void; root: (fn: () => void | (() => void)) => () => void; tree: (fn: () => void | (() => void)) => void; tracking: () => boolean };",
  $props: "declare const $props: <T = Record<string, unknown>>() => T;",
  $bindable: "declare const $bindable: <T>(initial?: T) => T;",
  $inspect: "declare const $inspect: (...values: unknown[]) => void;",
  $host: "declare const $host: () => unknown;",
};

// Fields that declare names rather than hold expressions.
const DECLARES = new Set([
  "EachBlock.context",
  "AwaitBlock.value",
  "AwaitBlock.error",
  "SnippetBlock.expression",
  "SnippetBlock.parameters",
  "LetDirective.expression",
]);

const LINE = /[^\n\r]+/g;
const TYPESCRIPT = /^(ts|typescript)$/;

/**
 * `text` as spaces, line breaks kept: a run at a time, 3x faster than a
 * character at a time.
 */
function blank(text: string): string {
  return text.replace(LINE, (run) => " ".repeat(run.length));
}

function isTypeScript(script: AST.Script | null): boolean {
  for (const attribute of script?.attributes ?? []) {
    if (attribute.name !== "lang" || !Array.isArray(attribute.value)) continue;
    const [value] = attribute.value;
    if (value?.type === "Text" && TYPESCRIPT.test(value.data)) {
      return true;
    }
  }
  return false;
}

/**
 * The markup's expressions, outermost first, in source order, and the
 * declarators of its `{let}` and `{const}` tags.
 */
function markupExpressions(fragment: AST.Fragment): {
  expressions: Spanned[];
  tags: Set<Node>;
} {
  const found: Spanned[] = [];
  const tags = new Set<Node>();
  const visit = (node: Node): void => {
    forEachChild(node, (value, key) => {
      if (isMarkup(value)) {
        visit(value);
      } else if (DECLARES.has(`${node.type}.${key}`)) {
        // A pattern: its default values are rare enough to skip.
      } else if (value.type === "VariableDeclaration") {
        // `{@const a = b}` and `{let a = b}`: lint `b`.
        for (const declarator of value.declarations) {
          if (node.type === "DeclarationTag") tags.add(declarator);
          if (declarator.init && hasSpan(declarator.init))
            found.push(declarator.init);
        }
      } else if (hasSpan(value)) {
        found.push(value);
      }
    });
  };
  visit(fragment);
  return { expressions: found, tags };
}

const MARKUP_TYPES = new Set([
  "Fragment",
  "Text",
  "Comment",
  "ExpressionTag",
  "HtmlTag",
  "ConstTag",
  "DeclarationTag",
  "DebugTag",
  "RenderTag",
  "AttachTag",
  "Attribute",
  "SpreadAttribute",
  "AnimateDirective",
  "BindDirective",
  "ClassDirective",
  "LetDirective",
  "OnDirective",
  "StyleDirective",
  "TransitionDirective",
  "UseDirective",
  "Component",
  "TitleElement",
  "SlotElement",
  "RegularElement",
  "SvelteBody",
  "SvelteBoundary",
  "SvelteComponent",
  "SvelteDocument",
  "SvelteElement",
  "SvelteFragment",
  "SvelteHead",
  "SvelteOptions",
  "SvelteSelf",
  "SvelteWindow",
  "IfBlock",
  "EachBlock",
  "AwaitBlock",
  "KeyBlock",
  "SnippetBlock",
]);

function isMarkup(node: Node): boolean {
  return MARKUP_TYPES.has(node.type);
}

function identifiers(node: Node): Identifier[] {
  const found: Identifier[] = [];
  walk(node, {
    enter(child) {
      if (child.type === "Identifier") found.push(child);
    },
  });
  return found;
}

// The names the markup declares, as opposed to an expression's own.
const MARKUP_KINDS = new Set([
  "each",
  "each-index",
  "let-directive",
  "snippet",
  "snippet-param",
  "const-tag",
  "await-value",
  "await-error",
]);

type Bound = { kind: string; declaration: Node };

// A `{let}` or `{const}` tag's name has the same kind as an expression's
// own `let` or `const`, so its declarator tells them apart.
const isMarkupName = (binding: Bound, tags: ReadonlySet<Node>): boolean =>
  MARKUP_KINDS.has(binding.kind) || tags.has(binding.declaration);

const FUNCTIONS = new Set([
  "FunctionExpression",
  "ArrowFunctionExpression",
  "FunctionDeclaration",
]);

/** Whether `node` awaits outside the functions in it, as `{await a}` can. */
function hasAwait(node: Node): boolean {
  let found = false;
  walk(node, {
    enter(child) {
      const { type } = child;
      if (type === "AwaitExpression") found = true;
      return found || FUNCTIONS.has(type) ? SKIP : undefined;
    },
  });
  return found;
}

/**
 * Turns `source`, a component, into a module for `bun lint`. The module
 * copies the scripts as text, so the AST needs neither the CSS nor the
 * comments, unless `full`: the compiler's warnings read both. A caller
 * that needs only one passes it alone.
 */
export function emit(
  source: string,
  full: boolean | { css?: boolean; comments?: boolean } = false,
): Emitted {
  const parsed =
    typeof full === "boolean" ? { css: full, comments: full } : full;
  const ast = parse(source, {
    css: parsed.css ?? false,
    comments: parsed.comments ?? false,
  });
  const scopes = analyzeScopes(ast);
  const runes = isRunesMode(source);
  const scriptNodes = [ast.module, ast.instance].filter((s) => s != null);
  const scripts = scriptNodes
    .map((s): [number, number] => [s.content.start, s.content.end])
    .sort((a, b) => a[0] - b[0]);
  const typescript = scriptNodes.some(isTypeScript);

  let code = "";
  let last = 0;
  for (const [start, end] of scripts) {
    code += blank(source.slice(last, start)) + source.slice(start, end);
    last = end;
  }
  code += blank(source.slice(last));

  const top = new Set([scopes.module, scopes.instance]);
  const inScript = (offset: number): boolean =>
    scripts.some(([start, end]) => offset >= start && offset < end);

  const reads = new Set<string>();
  const writes = new Set<string>();
  const declare = new Set<string>(DECLARED_BY_SVELTE);
  for (const scope of top) {
    for (const binding of scope.declarations.values()) {
      if (binding.kind === "reactive") declare.add(binding.name);
      const variable =
        binding.kind === "let" ||
        binding.kind === "var" ||
        binding.kind === "reactive";
      // A parent writes a prop.
      if (binding.prop && variable) writes.add(binding.name);
      for (const reference of binding.references) {
        if (reference.store) {
          reads.add(binding.name);
          declare.add(`$${binding.name}`);
          // `$count = 1` sets the store.
          reads.add(`$${binding.name}`);
        }
        if (inScript(reference.node.start)) continue;
        if (reference.reads) reads.add(binding.name);
        if (reference.writes && variable) writes.add(binding.name);
      }
    }
  }
  // A top-level snippet is in the markup's scope, so a script that passes
  // one along refers to a global.
  for (const node of ast.fragment.nodes) {
    if (node.type === "SnippetBlock") declare.add(node.expression.name);
  }
  for (const scope of top) {
    for (const [name, binding] of scope.declarations) {
      if (binding.kind !== "reactive") declare.delete(name);
    }
  }

  // `debugger` is reported by bun lint's default rules, so the directive
  // is always used and bun lint doesn't report it.
  code += "\n/* eslint-disable */\ndebugger;\n";
  if (typescript) {
    // Typed stubs, so type-aware rules read a `$state(0)` as a number
    // instead of `any`: the annotation a prop declares is the destructure's
    // contextual type, as it is for Svelte.
    const declared = new Set<string>();
    for (const scope of top)
      for (const name of scope.declarations.keys()) declared.add(name);
    const stubs = DECLARED_BY_SVELTE.filter((name) => !declared.has(name)).map(
      (name) => RUNE_STUBS[name] ?? `declare const ${name}: unknown;`,
    );
    code += `declare const __svelte: (...args: unknown[]) => void;\n${stubs.join("\n")}\n`;
    const dynamic = [...declare].filter(
      (name) => !DECLARED_BY_SVELTE.includes(name),
    );
    if (dynamic.length > 0) code += `var ${dynamic.join(", ")};\n`;
  } else {
    code += `var __svelte, ${[...declare].join(", ")};\n`;
  }
  code += `(() => { ${[...reads].map((name) => `${name};`).join(" ")} ${[
    ...writes,
  ]
    .map((name) => `${name} = ${name};`)
    .join(" ")} });\n/* eslint-enable */\n`;

  // A markup name is a parameter of the function around its
  // expression, so the checker sees it declared: a snippet parameter
  // keeps its annotation, an each index is a number, and the rest is
  // `unknown`, which says less than Svelte knows but more than `any`.
  const paramFor = (binding: {
    kind: string;
    name: string;
    node?: { start: number; end: number } | null;
  }): string => {
    const { name } = binding;
    if (!typescript) return name;
    if (binding.kind === "each-index") return `${name}: number`;
    if (binding.kind === "snippet-param" && binding.node) {
      const text = source.slice(binding.node.start, binding.node.end);
      if (
        text.startsWith(name) &&
        text.slice(name.length).trimStart().startsWith(":")
      )
        return text;
    }
    return `${name}: unknown`;
  };

  const segments: Segment[] = [];
  const { expressions, tags } = markupExpressions(ast.fragment);
  for (const expression of expressions) {
    const local = new Map<string, string>();
    // A `{let}` tag's name is a `let`, since a parameter that the markup
    // writes is a `no-param-reassign` problem.
    const lets = new Map<string, string>();
    for (const id of identifiers(expression)) {
      const binding = scopes.bindingOf(id);
      if (!binding || !isMarkupName(binding, tags)) continue;
      const names = binding.kind === "let" ? lets : local;
      if (!names.has(binding.name)) names.set(binding.name, paramFor(binding));
    }
    // The parameters are the names the markup declares, so the
    // expression's names are bound instead of read as globals.
    const wrapped = local.size > 0 || lets.size > 0;
    const block =
      lets.size > 0 ? `{ let ${[...lets.values()].join(", ")}; return ` : "";
    code += wrapped
      ? `__svelte(${hasAwait(expression) ? "async " : ""}(${[...local.values()].join(", ")}) => ${block}(`
      : "__svelte(";
    segments.push({
      module: code.length,
      source: expression.start,
      length: expression.end - expression.start,
    });
    code += `${source.slice(expression.start, expression.end)}${wrapped ? `)${block && "; }"})` : ")"};\n`;
  }

  return { code, typescript, scripts, segments, ast, scopes, runes, tags };
}

/**
 * The component offset for `offset` in the module, or `null` outside the
 * linted code.
 */
export function toSource(
  emitted: Pick<Emitted, "scripts" | "segments">,
  offset: number,
): number | null {
  for (const [start, end] of emitted.scripts) {
    if (offset >= start && offset <= end) return offset;
  }
  for (const segment of emitted.segments) {
    if (offset >= segment.module && offset <= segment.module + segment.length) {
      return segment.source + offset - segment.module;
    }
  }
  return null;
}
