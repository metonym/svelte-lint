import type { AST, Binding } from "svelte-ast";
import { forEachChild, markupVisitorKeys, walk } from "svelte-ast/walk";

import type { Diagnostic, Fix } from "./diagnostic.ts";
import { effectSelfUpdates } from "./effect-rules.ts";
import type { Emitted } from "./emit.ts";
import { hiddenInputs } from "./hidden-inputs.ts";
import { navigationIssues } from "./navigation-rules.ts";

type Element = AST.RegularElement | AST.SvelteElement | AST.Component;

interface Context {
  emitted: Emitted;
  source: string;
  report(
    node: { start: number; end: number },
    message: string,
    fix?: Fix,
    help?: string,
  ): void;
}

interface TemplateRule {
  description: string;
  /** Its default severity; `error` unless set. */
  level?: "warn" | "off";
  check(element: Element, context: Context): void;
  each?(block: AST.EachBlock, context: Context): void;
  htmlTag?(tag: AST.HtmlTag, context: Context): void;
  debugTag?(tag: AST.DebugTag, context: Context): void;
  /** Expression tags in text content, never in attributes. */
  expressionTag?(tag: AST.ExpressionTag, context: Context): void;
  ifBlock?(block: AST.IfBlock, context: Context): void;
  /** Called once per component, for a rule that reads its script. */
  component?(context: Context): void;
}

function attribute(element: Element, name: string): AST.Attribute | undefined {
  const html = element.type === "RegularElement";
  return element.attributes.find(
    (a): a is AST.Attribute =>
      a.type === "Attribute" &&
      (html ? a.name.toLowerCase() === name : a.name === name),
  );
}

/**
 * An attribute's value when the markup spells it out, `true` for a bare
 * one, else `undefined`.
 */
function staticValue(
  attr: AST.Attribute | undefined,
): string | true | undefined {
  if (!attr) return undefined;
  if (attr.value === true) return true;
  const values = Array.isArray(attr.value) ? attr.value : [attr.value];
  if (values.length === 1) {
    const [value] = values;
    if (!value) return undefined;
    if (value.type === "Text") return value.data;
    if (value.expression.type === "Literal")
      return String(value.expression.value);
  }
  return undefined;
}

const hasSpread = (element: Element): boolean =>
  element.attributes.some((a) => a.type === "SpreadAttribute");

const FOCUSABLE = new Set([
  "button",
  "select",
  "textarea",
  "iframe",
  "summary",
]);

function isFocusable(element: Element): boolean {
  if (element.type !== "RegularElement") return false;
  const name = element.name.toLowerCase();
  const tabindex = staticValue(attribute(element, "tabindex"));
  if (typeof tabindex === "string" && Number(tabindex) < 0) return false;
  if (tabindex !== undefined) return true;
  if (FOCUSABLE.has(name)) return true;
  if ((name === "a" || name === "area") && attribute(element, "href"))
    return true;
  if (name === "input")
    return staticValue(attribute(element, "type")) !== "hidden";
  return attribute(element, "contenteditable") != null;
}

// Spans and raw spellings are stripped, so two expressions written
// differently compare as the same when they are the same.
const SPANS = new Set(["start", "end", "loc", "raw"]);

function shape(node: unknown): string {
  const plain = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(plain);
    if (typeof value === "object" && value !== null)
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => !SPANS.has(key))
          .map(([key, entry]) => [key, plain(entry)]),
      );
    return value;
  };
  return JSON.stringify(plain(node)) ?? "";
}

/** The 1-based line `offset` is on. */
const lineOf = (source: string, offset: number): number =>
  source.slice(0, offset).split("\n").length;

// Each directive of a duplicate pair is reported, as
// eslint-plugin-svelte reports them, so neither looks original.
function duplicateDirectives(
  element: Element,
  context: Context,
  type: "OnDirective" | "UseDirective",
  prefix: "on" | "use",
): void {
  // Fewer than two of these directives cannot duplicate: most
  // elements have none, so count before allocating groups or shapes.
  let count = 0;
  for (const attr of element.attributes) if (attr.type === type) count++;
  if (count < 2) return;
  const groups = new Map<
    string,
    { start: number; end: number; name: string }[]
  >();
  for (const attr of element.attributes) {
    if (attr.type !== type) continue;
    const key = `${attr.name}\n${attr.expression ? shape(attr.expression) : ""}`;
    groups.set(key, [...(groups.get(key) ?? []), attr]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const directive of group) {
      const others = group
        .filter((other) => other !== directive)
        .map((other) => `L${lineOf(context.source, other.start)}`)
        .join(", ");
      context.report(
        directive,
        `This \`${prefix}:${directive.name}\` directive is the same and duplicate directives in ${others}.`,
      );
    }
  }
}

// Terms, not atoms, so `a || b` covers a later `a` and `a` covers a
// later `a && b`; anything else is one atom in one term.
function conditionTerms(node: AST.SvelteNode): Set<string>[] {
  if (node.type === "LogicalExpression" && node.operator === "||")
    return [...conditionTerms(node.left), ...conditionTerms(node.right)];
  if (node.type === "LogicalExpression" && node.operator === "&&") {
    const joined: Set<string>[] = [];
    for (const left of conditionTerms(node.left))
      for (const right of conditionTerms(node.right))
        joined.push(new Set([...left, ...right]));
    return joined;
  }
  return [new Set([shape(node)])];
}

// A condition is covered when each of its terms contains a previous
// term: it can only run where a previous branch already did.
const covered = (condition: Set<string>[], previous: Set<string>[]): boolean =>
  condition.every((term) =>
    previous.some((prior) => [...prior].every((atom) => term.has(atom))),
  );

// Names a server has no value for, so reading one there throws.
const BROWSER_GLOBALS = new Set([
  "window",
  "document",
  "navigator",
  "location",
  "history",
  "localStorage",
  "sessionStorage",
  "customElements",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "addEventListener",
  "removeEventListener",
  "alert",
  "prompt",
  "confirm",
  "HTMLElement",
  "Element",
  "Node",
  "MutationObserver",
  "ResizeObserver",
  "IntersectionObserver",
]);

const EQUALS: ReadonlySet<string> = new Set(["===", "=="]);
const DIFFERS: ReadonlySet<string> = new Set(["!==", "!="]);

// Top level only, since a function can wait for the browser while a
// script's top level cannot: it runs when a server renders the
// component, where these names are undefined.
function topLevelBrowserGlobals(
  program: AST.SvelteNode,
  scopes: Context["emitted"]["scopes"],
  report: Context["report"],
): void {
  const browserLocals = new Set<string>();
  walk(program, {
    enter(node) {
      if (
        node.type !== "ImportDeclaration" ||
        node.source.value !== "$app/environment"
      )
        return;
      for (const specifier of node.specifiers) {
        if (
          specifier.type === "ImportSpecifier" &&
          specifier.imported.type === "Identifier" &&
          specifier.imported.name === "browser"
        )
          browserLocals.add(specifier.local.name);
      }
    },
  });

  const guardsOf = (test: AST.SvelteNode, holds: boolean): Set<string> => {
    if (test.type === "Identifier" && browserLocals.has(test.name))
      return new Set(holds ? BROWSER_GLOBALS : []);
    if (test.type === "UnaryExpression" && test.operator === "!")
      return guardsOf(test.argument, !holds);
    // Both sides are known only of a true `&&` and a false `||`.
    if (
      test.type === "LogicalExpression" &&
      test.operator === (holds ? "&&" : "||")
    )
      return new Set([
        ...guardsOf(test.left, holds),
        ...guardsOf(test.right, holds),
      ]);
    if (
      test.type === "BinaryExpression" &&
      (holds ? DIFFERS : EQUALS).has(test.operator)
    ) {
      for (const [side, other] of [
        [test.left, test.right],
        [test.right, test.left],
      ] as const) {
        if (
          side.type === "UnaryExpression" &&
          side.operator === "typeof" &&
          side.argument.type === "Identifier" &&
          other.type === "Literal" &&
          other.value === "undefined"
        )
          // With no `window` there is no browser at all, so nothing
          // else in the block can run either.
          return side.argument.name === "window"
            ? new Set(BROWSER_GLOBALS)
            : new Set([side.argument.name]);
      }
    }
    return new Set();
  };

  const visitWhen = (
    node: AST.SvelteNode,
    guarded: ReadonlySet<string>,
    test: AST.SvelteNode,
    holds: boolean,
  ) => visit(node, new Set([...guarded, ...guardsOf(test, holds)]));

  const visit = (node: AST.SvelteNode, guarded: ReadonlySet<string>): void => {
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression" ||
      node.type === "ImportDeclaration" ||
      node.type === "BreakStatement" ||
      node.type === "ContinueStatement"
    )
      return;
    if (node.type === "Identifier") {
      if (
        BROWSER_GLOBALS.has(node.name) &&
        !guarded.has(node.name) &&
        !scopes.bindingOf(node)
      )
        report(
          node,
          `\`${node.name}\` is a browser global, so it throws during server rendering.`,
          undefined,
          "Use it in `onMount` or an `$effect`, or guard it with `browser` from `$app/environment`.",
        );
      return;
    }
    // `typeof window` itself is safe, and is the usual guard.
    if (node.type === "UnaryExpression") {
      if (node.operator === "typeof" && node.argument.type === "Identifier")
        return;
      visit(node.argument, guarded);
      return;
    }
    if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
      visit(node.test, guarded);
      visitWhen(node.consequent, guarded, node.test, true);
      if (node.alternate) visitWhen(node.alternate, guarded, node.test, false);
      return;
    }
    if (node.type === "LogicalExpression" && node.operator !== "??") {
      visit(node.left, guarded);
      visitWhen(node.right, guarded, node.left, node.operator === "&&");
      return;
    }
    if (node.type === "MemberExpression") {
      visit(node.object, guarded);
      if (node.computed) visit(node.property, guarded);
      return;
    }
    if (node.type === "Property") {
      visit(node.value, guarded);
      if (node.computed) visit(node.key, guarded);
      return;
    }
    if (
      node.type === "ExportNamedDeclaration" ||
      node.type === "ExportAllDeclaration"
    ) {
      if ("declaration" in node && node.declaration)
        visit(node.declaration, guarded);
      return;
    }
    if (node.type === "LabeledStatement") {
      visit(node.body, guarded);
      return;
    }
    if (node.type.startsWith("TS")) return;
    forEachChild(node, (child, key) => {
      if (
        key === "label" ||
        key === "specifiers" ||
        key === "source" ||
        key === "typeAnnotation" ||
        key === "typeParameters" ||
        key === "typeArguments" ||
        key === "implements"
      )
        return;
      visit(child, guarded);
    });
  };
  visit(program, new Set());
}

function withoutAssertions(node: AST.SvelteNode): AST.SvelteNode {
  let current = node;
  while (
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "TSInstantiationExpression"
  )
    current = current.expression;
  return current;
}

// Only the forms that must be objects: a call may return a
// string, and a variable may be reassigned one later on.
function rendersAsObject(
  node: AST.SvelteNode,
  scopes: Context["emitted"]["scopes"],
): boolean {
  const expr = withoutAssertions(node);
  if (expr.type === "ObjectExpression") return true;
  if (expr.type !== "Identifier") return false;
  const binding = scopes.bindingOf(expr);
  const initial = binding?.initial;
  if (initial?.type === "ObjectExpression") return true;
  return (
    initial?.type === "CallExpression" &&
    initial.arguments[0]?.type === "ObjectExpression" &&
    (binding?.rune === "$state" || binding?.rune === "$state.raw")
  );
}

// Expression tags in attributes and directives render into the
// attribute, not the text, so only a tag among an element's
// children is text content.
const IN_ATTRIBUTE = new Set([
  "Attribute",
  "SpreadAttribute",
  "OnDirective",
  "BindDirective",
  "UseDirective",
  "ClassDirective",
  "StyleDirective",
  "AnimateDirective",
  "LetDirective",
]);

// Properties and calls that write to an element in ways Svelte
// also manages, so a script writing through `bind:this` fights it.
const DOM_WRITES = new Set([
  "innerHTML",
  "outerHTML",
  "textContent",
  "innerText",
  "className",
]);
const DOM_CALLS = new Set([
  "append",
  "appendChild",
  "prepend",
  "insertBefore",
  "replaceChild",
  "replaceChildren",
  "removeChild",
  "remove",
  "setAttribute",
  "setAttributeNS",
  "removeAttribute",
  "toggleAttribute",
  "before",
  "after",
  "replaceWith",
]);
const CLASS_LIST_CALLS = new Set(["add", "remove", "toggle", "replace"]);

// Through member chains and assertions, since a write may
// hide behind either.
function rootBinding(
  node: AST.SvelteNode,
  scopes: Context["emitted"]["scopes"],
): Binding | null {
  let current = withoutAssertions(node);
  while (current.type === "MemberExpression")
    current = withoutAssertions(current.object);
  return current.type === "Identifier" ? scopes.bindingOf(current) : null;
}

const memberName = (node: AST.SvelteNode): string | undefined =>
  node.type === "MemberExpression" &&
  !node.computed &&
  node.property.type === "Identifier"
    ? node.property.name
    : undefined;

const CSS_VALUE = (value: string): string =>
  value.trim().replace(/\s+/gu, " ").toLowerCase();

interface CssProperty {
  property: string;
  value: string;
}

// Which declarations repeat a property, by index. A consecutive
// pair with different values is a fallback chain (`display:
// -webkit-box; display: flex`), which is how CSS writes one, so
// it stands; custom properties accept any value, so a repeat of
// one is always dead.
function repeatedProperties(
  declarations: readonly CssProperty[],
  consecutive: readonly boolean[],
): number[] {
  const seen = new Map<string, { value: string; index: number }>();
  const repeated: number[] = [];
  let index = 0;
  for (const { property, value } of declarations) {
    const key = property.trim().toLowerCase();
    if (key.length > 0) {
      const prior = seen.get(key);
      if (prior) {
        const fallback =
          consecutive[index] &&
          prior.index === index - 1 &&
          CSS_VALUE(prior.value) !== CSS_VALUE(value);
        if (!fallback || key.startsWith("--")) repeated.push(index);
      }
      seen.set(key, { value, index });
    }
    index++;
  }
  return repeated;
}

const REPEATED = (property: string): string =>
  `\`${property}\` is set twice in one block, so the earlier value never applies.`;

type CssReport = (
  node: { start: number; end: number },
  property: string,
) => void;

function scanCssBlock(
  children: AST.CSS.Block["children"],
  report: CssReport,
): void {
  const declarations: { node: AST.CSS.Declaration; child: number }[] = [];
  for (const [index, child] of children.entries())
    if (child.type === "Declaration")
      declarations.push({ node: child, child: index });
  const consecutive: boolean[] = [];
  let priorChild = -1;
  for (const entry of declarations) {
    consecutive.push(priorChild >= 0 && entry.child === priorChild + 1);
    priorChild = entry.child;
  }
  for (const index of repeatedProperties(
    declarations.map((entry) => entry.node),
    consecutive,
  )) {
    const entry = declarations[index];
    if (entry) report(entry.node, entry.node.property);
  }
}

function scanCss(node: AST.CSS.Node, report: CssReport): void {
  if (node.type === "Block") {
    scanCssBlock(node.children, report);
    for (const child of node.children)
      if (child.type !== "Declaration") scanCss(child, report);
  } else if (node.type === "Rule" || node.type === "Atrule") {
    if (node.block) scanCss(node.block, report);
  } else if (node.type === "StyleSheet") {
    for (const child of node.children) scanCss(child, report);
  }
}

/** Rules for the markup, which a linter for JavaScript can't see. */
export const templateRules: Record<string, TemplateRule> = {
  "svelte/no-effect-self-update": {
    description:
      "Don't write a `$state` in an `$effect` that also reads it: the effect runs again after each write.",
    level: "warn",
    check() {},
    component(context) {
      if (!context.emitted.runes) return;
      for (const { node, name } of effectSelfUpdates(
        context.emitted.ast,
        context.emitted.scopes,
      )) {
        context.report(
          node,
          `This $effect writes ${name}, which it also reads, so it runs again after each write.`,
          undefined,
          `Read ${name} with untrack(() => ${name}), or compute it with $derived.`,
        );
      }
    },
  },
  "svelte/no-at-html-tags": {
    description:
      "Don't insert raw HTML with `{@html}`: it can lead to XSS attack.",
    level: "warn",
    check() {},
    htmlTag(tag, context) {
      context.report(tag, "`{@html}` can lead to XSS attack.");
    },
  },
  "svelte/no-navigation-without-resolve": {
    description:
      "Resolve internal navigation with `resolve()` from `$app/paths`, in `<a href>` and in `goto()`/`pushState()`/`replaceState()`.",
    level: "warn",
    check() {},
    component(context) {
      for (const issue of navigationIssues(
        context.emitted.ast,
        context.emitted.scopes,
        context.source,
      )) {
        context.report(issue.node, issue.message);
      }
    },
  },
  "svelte/require-each-key": {
    description:
      "Key `{#each}` blocks, so Svelte moves rows instead of rewriting them.",
    check() {},
    each(block, context) {
      if (block.key || !block.context) return;
      const end = block.context.end;
      context.report(
        { start: block.start, end },
        "This {#each} block has no key.",
        undefined,
        "Add a key, as in {#each items as item (item.id)}.",
      );
    },
  },
  "svelte/no-bind-value-on-checkable-inputs": {
    description:
      "Bind a checkbox's `checked` or a radio's `group`, not its `value`.",
    check(element, context) {
      if (
        element.type !== "RegularElement" ||
        element.name.toLowerCase() !== "input"
      )
        return;
      const type = staticValue(attribute(element, "type"));
      if (type !== "checkbox" && type !== "radio") return;
      for (const a of element.attributes) {
        if (a.type !== "BindDirective" || a.name !== "value") continue;
        const name = type === "checkbox" ? "checked" : "group";
        const nameStart = a.start + "bind:".length;
        context.report(
          a,
          `bind:value doesn't track whether this ${type} is checked.`,
          type === "checkbox"
            ? { start: nameStart, end: nameStart + 5, text: name }
            : undefined,
          `Use bind:${name}.`,
        );
      }
    },
  },
  "svelte/button-has-type": {
    description:
      "Give a `<button>` a `type`: one in a form submits it by default.",
    check(element, context) {
      if (
        element.type !== "RegularElement" ||
        element.name.toLowerCase() !== "button"
      )
        return;
      const type = attribute(element, "type");
      if (!type) {
        // `{...$$restProps}` may pass one.
        if (hasSpread(element)) return;
        context.report(
          { start: element.start, end: element.start + 7 },
          "This button has no type.",
          undefined,
          'Add type="button", or type="submit" for one that submits a form.',
        );
        return;
      }
      const value = staticValue(type);
      if (
        typeof value === "string" &&
        !["button", "submit", "reset"].includes(value)
      ) {
        context.report(type, `"${value}" isn't a button type.`);
      }
    },
  },
  "svelte/no-aria-hidden-on-focusable": {
    description: "Don't hide a focusable element from assistive technology.",
    check(element, context) {
      const hidden = attribute(element, "aria-hidden");
      if (staticValue(hidden) !== "true" || !isFocusable(element) || !hidden)
        return;
      context.report(
        hidden,
        'aria-hidden="true" hides a focusable element from screen readers, but not from the keyboard.',
        undefined,
        'Remove aria-hidden, or add tabindex="-1" to take it out of the tab order.',
      );
    },
  },
  "svelte/no-at-debug-tags": {
    description: "Remove `{@debug}` tags: they log values to the console.",
    level: "warn",
    check() {},
    debugTag(tag, context) {
      context.report(tag, "Unexpected `{@debug}`.");
    },
  },
  "svelte/no-inspect": {
    description: "Remove `$inspect` calls: they log values to the console.",
    level: "warn",
    check() {},
    component(context) {
      const { scopes } = context.emitted;
      for (const script of [
        context.emitted.ast.module,
        context.emitted.ast.instance,
      ]) {
        if (!script) continue;
        // A script that never names the rune cannot call it; an
        // escaped `$` still counts as naming it.
        const text = context.source.slice(
          script.content.start,
          script.content.end,
        );
        if (!/(?:\$|\\u(?:0024|\{24\}))inspect\b/u.test(text)) continue;
        // A binding named `$inspect` would be the app's, not the rune.
        const scope =
          script === context.emitted.ast.module
            ? scopes.module
            : scopes.instance;
        walk(script.content, {
          enter(node) {
            if (
              node.type !== "CallExpression" ||
              node.callee.type !== "Identifier"
            )
              return;
            if (
              node.callee.name === "$inspect" &&
              scope?.get("$inspect") === null
            )
              context.report(
                node.callee,
                "`$inspect` logs values to the console.",
              );
          },
        });
      }
    },
  },
  "svelte/no-target-blank": {
    description:
      'Give a link that opens a new tab `rel="noopener noreferrer"`.',
    level: "warn",
    check(element, context) {
      if (element.type !== "RegularElement") return;
      const name = element.name.toLowerCase();
      if (name !== "a" && name !== "area") return;
      const target = attribute(element, "target");
      const value = staticValue(target);
      if (
        !target ||
        typeof value !== "string" ||
        value.toLowerCase() !== "_blank"
      )
        return;
      // A spread may pass a `rel`, and a computed one may hold a token.
      if (hasSpread(element)) return;
      const relAttr = attribute(element, "rel");
      const rel = staticValue(relAttr);
      if (rel === undefined && relAttr) return;
      const tokens =
        typeof rel === "string" ? rel.toLowerCase().split(/\s+/) : [];
      if (!tokens.includes("noopener") || !tokens.includes("noreferrer"))
        context.report(
          target,
          'Using target="_blank" without rel="noopener noreferrer" is a security risk.',
        );
    },
  },
  "svelte/no-dupe-on-directives": {
    description: "Don't repeat an `on:` directive with the same handler.",
    check(element, context) {
      duplicateDirectives(element, context, "OnDirective", "on");
    },
  },
  "svelte/no-dupe-use-directives": {
    description: "Don't repeat a `use:` directive with the same argument.",
    check(element, context) {
      duplicateDirectives(element, context, "UseDirective", "use");
    },
  },
  "svelte/no-dupe-else-if-blocks": {
    description: "Remove an `{:else if}` a previous condition already covers.",
    check() {},
    component(context) {
      // No `{#if}` in the source means no IfBlock to walk for.
      if (!context.source.includes("{#if")) return;
      const claimed = new Set<AST.IfBlock>();
      walk(
        context.emitted.ast.fragment,
        {
          enter(node) {
            if (node.type !== "IfBlock" || claimed.has(node)) return;
            const previous: Set<string>[] = [];
            let block: AST.IfBlock | null = node;
            while (block) {
              claimed.add(block);
              const terms = conditionTerms(block.test);
              if (previous.length > 0 && covered(terms, previous))
                context.report(
                  block.test,
                  "This branch can never execute. Its condition is a duplicate or covered by previous conditions in the `{#if}` / `{:else if}` chain.",
                );
              previous.push(...terms);
              // An else-if is the one IfBlock in the alternate fragment.
              const only: AST.SvelteNode | undefined =
                block.alternate?.nodes.length === 1
                  ? block.alternate.nodes[0]
                  : undefined;
              block = only?.type === "IfBlock" ? only : null;
            }
          },
        },
        markupVisitorKeys,
      );
    },
  },
  "svelte/no-top-level-browser-globals": {
    description:
      "Don't read a browser global at the top level: a server rendering the component has none.",
    // Off by default, as upstream's recommended set has it out: test
    // fixtures and client-only apps read globals on purpose.
    level: "off",
    check() {},
    component(context) {
      for (const script of [
        context.emitted.ast.module,
        context.emitted.ast.instance,
      ])
        if (script)
          topLevelBrowserGlobals(
            script.content,
            context.emitted.scopes,
            (node, message, fix, help) =>
              context.report(node, message, fix, help),
          );
    },
  },
  "svelte/no-object-in-text-mustaches": {
    description: "Don't render an object as text: it prints `[object Object]`.",
    check() {},
    expressionTag(tag, context) {
      if (rendersAsObject(tag.expression, context.emitted.scopes))
        context.report(
          tag.expression,
          "This renders an object as text, which prints `[object Object]`.",
          undefined,
          "Render one of its properties, or `JSON.stringify` it.",
        );
    },
  },
  "svelte/no-dom-manipulating": {
    description:
      "Don't write to a `bind:this` element from script: Svelte owns it.",
    level: "warn",
    check() {},
    component(context) {
      if (!context.source.includes("bind:this")) return;
      const { ast, scopes } = context.emitted;
      const refs = new Set<Binding>();
      walk(
        ast.fragment,
        {
          enter(node) {
            if (node.type !== "RegularElement" && node.type !== "SvelteElement")
              return;
            for (const attr of node.attributes) {
              if (
                attr.type !== "BindDirective" ||
                attr.name !== "this" ||
                attr.expression?.type !== "Identifier"
              )
                continue;
              const binding = scopes.bindingOf(attr.expression);
              if (binding) refs.add(binding);
            }
          },
        },
        markupVisitorKeys,
      );
      if (refs.size === 0) return;
      const names = [...refs].map((binding) => binding.name);
      for (const script of [ast.module, ast.instance]) {
        if (!script) continue;
        // A script that never names a bound ref cannot write one.
        const text = context.source.slice(
          script.content.start,
          script.content.end,
        );
        if (!names.some((name) => text.includes(name))) continue;
        walk(script.content, {
          enter(node) {
            const report = (
              target: { start: number; end: number },
              binding: Binding,
            ) =>
              context.report(
                target,
                `Don't write to \`${binding.name}\`: Svelte owns the element, bound with \`bind:this\`.`,
                undefined,
                "Keep the value in state and let Svelte render it, or use a `use:` action for imperative layout.",
              );
            if (
              node.type === "AssignmentExpression" &&
              node.left.type === "MemberExpression"
            ) {
              const binding = rootBinding(node.left, scopes);
              if (!binding || !refs.has(binding)) return;
              const written = memberName(node.left);
              const viaStyle = memberName(node.left.object) === "style";
              if (
                viaStyle ||
                (withoutAssertions(node.left.object).type === "Identifier" &&
                  written !== undefined &&
                  DOM_WRITES.has(written))
              )
                report(node, binding);
              return;
            }
            if (
              node.type !== "CallExpression" ||
              node.callee.type !== "MemberExpression" ||
              node.callee.computed
            )
              return;
            const method = memberName(node.callee);
            if (method === undefined) return;
            const binding = rootBinding(node.callee, scopes);
            if (!binding || !refs.has(binding)) return;
            const viaClassList = memberName(node.callee.object) === "classList";
            if (
              viaClassList
                ? CLASS_LIST_CALLS.has(method)
                : DOM_CALLS.has(method)
            )
              report(node, binding);
          },
        });
      }
    },
  },
  "svelte/no-dupe-style-properties": {
    description:
      "Don't set a CSS property twice in one block: the later value wins.",
    check(element, context) {
      if (element.type !== "RegularElement") return;
      const style = attribute(element, "style");
      if (!style || style.value === true) return;
      const parts = Array.isArray(style.value) ? style.value : [style.value];
      const first = parts[0];
      if (!first || parts.some((part) => part.type !== "Text")) return;
      const text = parts
        .map((part) => context.source.slice(part.start, part.end))
        .join("");
      const base = first.start;
      const declarations: (CssProperty & { at: number })[] = [];
      const consecutive: boolean[] = [];
      let previous = false;
      let at = 0;
      for (const segment of text.split(";")) {
        const colon = segment.indexOf(":");
        const trimmed = segment.trim();
        if (colon > 0 && trimmed.length > 0) {
          declarations.push({
            property: segment.slice(0, colon),
            value: segment.slice(colon + 1),
            at: at + (segment.length - segment.trimStart().length),
          });
          consecutive.push(previous);
          previous = true;
        } else {
          previous = false;
        }
        at += segment.length + 1;
      }
      for (const index of repeatedProperties(declarations, consecutive)) {
        const declaration = declarations[index];
        if (!declaration) continue;
        context.report(
          {
            start: base + declaration.at,
            end:
              base +
              declaration.at +
              declaration.property.trim().length +
              1 +
              declaration.value.length,
          },
          REPEATED(declaration.property.trim()),
          undefined,
          "Remove the earlier declaration.",
        );
      }
    },
    component(context) {
      const { css } = context.emitted.ast;
      if (css)
        scanCss(css, (node, property) =>
          context.report(
            node,
            REPEATED(property),
            undefined,
            "Remove the earlier declaration.",
          ),
        );
    },
  },
  "svelte/no-dupe-if-branches": {
    description:
      "Don't render the same thing in both branches of an `{#if}`: the condition decides nothing.",
    check() {},
    ifBlock(block, context) {
      if (!block.alternate) return;
      if (
        block.consequent.nodes.length === 0 ||
        block.consequent.nodes.length !== block.alternate.nodes.length
      )
        return;
      if (shape(block.consequent.nodes) !== shape(block.alternate.nodes))
        return;
      const first = block.alternate.nodes[0];
      const last = block.alternate.nodes[block.alternate.nodes.length - 1];
      if (!first || !last) return;
      context.report(
        { start: first.start, end: last.end },
        "Both branches render the same thing, so this condition decides nothing.",
        undefined,
        "Render it once, outside the `{#if}`, or make the branches differ.",
      );
    },
  },
  "svelte/no-reactive-literals": {
    description:
      "Don't assign a literal in a reactive declaration: it runs once and never changes.",
    level: "warn",
    check() {},
    component(context) {
      if (context.emitted.runes || !context.source.includes("$:")) return;
      const instance = context.emitted.ast.instance;
      if (!instance) return;
      for (const stmt of instance.content.body) {
        if (stmt.type !== "LabeledStatement" || stmt.label.name !== "$")
          continue;
        const { body } = stmt;
        if (body.type !== "ExpressionStatement") continue;
        const { expression } = body;
        if (
          expression.type !== "AssignmentExpression" ||
          expression.right.type !== "Literal"
        )
          continue;
        context.report(
          expression,
          "This reactive declaration assigns a literal, so it runs once and never updates.",
          undefined,
          "Declare the variable with `let` instead.",
        );
      }
    },
  },
  "svelte/no-hidden-reactive-inputs": {
    description:
      "Name each input of a `$:` statement or markup expression in it, not only in a function it calls.",
    level: "off",
    check() {},
    component(context) {
      if (context.emitted.runes) return;
      const { ast, scopes } = context.emitted;
      for (const { site, names } of hiddenInputs(ast, scopes)) {
        const list = names.map((name) => `\`${name}\``).join(", ");
        context.report(
          site,
          `${list} ${names.length === 1 ? "is" : "are"} read by a function this calls, so this doesn't run again when ${names.length === 1 ? "it changes" : "they change"}.`,
          undefined,
          "Pass it to the function, or name it with `void`.",
        );
      }
    },
  },
  "svelte/no-index-key": {
    description: "Don't key an `{#each}` block by its index: it moves nothing.",
    level: "warn",
    check() {},
    each(block, context) {
      if (!block.key || block.key.type !== "Identifier" || !block.index) return;
      if (block.key.name !== block.index) return;
      context.report(
        block.key,
        "Keying by the index is the same as no key: Svelte patches rows in place either way.",
        undefined,
        "Key by a stable id from the item, as in `(item.id)`, or drop the key.",
      );
    },
  },
  // Its problems come from analyze.ts, which compares the warnings a
  // component gives with and without its `svelte-ignore` comments.
  "svelte/no-unused-svelte-ignore": {
    description: "Remove a `svelte-ignore` code that silences no warning.",
    level: "warn",
    check() {},
  },
};

// Only the rules a run turned on run, so a rule the config set to
// `off` costs no walk of the markup.
export function lintTemplate(
  file: string,
  source: string,
  emitted: Emitted,
  severities: Record<string, "error" | "warn" | "off">,
): Diagnostic[] {
  const active = Object.entries(templateRules).filter(
    ([name]) => (severities[name] ?? "off") !== "off",
  );
  if (active.length === 0) return [];
  const diagnostics: Diagnostic[] = [];
  const contexts = active.map(([name, rule]) => {
    const context: Context = {
      emitted,
      source,
      report(node, message, fix, help) {
        diagnostics.push({
          file,
          rule: name,
          severity: severities[name] === "warn" ? "warn" : "error",
          message,
          start: node.start,
          end: node.end,
          ...(fix && { fix }),
          ...(help !== undefined && { help }),
        });
      },
    };
    return { rule, context };
  });
  for (const { rule, context } of contexts) rule.component?.(context);
  // One walk, not two, when a rule wants text expression tags:
  // tracking attribute depth here, so no second pass over the
  // fragment, and inside an attribute a tag renders into the
  // attribute, not the text.
  const wantsTags = contexts.some(
    ({ rule }) => rule.expressionTag !== undefined,
  );
  let inAttribute = 0;
  walk(
    emitted.ast.fragment,
    {
      enter(node) {
        if (wantsTags && IN_ATTRIBUTE.has(node.type)) inAttribute++;
        if (
          node.type === "RegularElement" ||
          node.type === "SvelteElement" ||
          node.type === "Component"
        ) {
          for (const { rule, context } of contexts) rule.check(node, context);
        } else if (node.type === "EachBlock") {
          for (const { rule, context } of contexts) rule.each?.(node, context);
        } else if (node.type === "HtmlTag") {
          for (const { rule, context } of contexts)
            rule.htmlTag?.(node, context);
        } else if (node.type === "DebugTag") {
          for (const { rule, context } of contexts)
            rule.debugTag?.(node, context);
        } else if (node.type === "IfBlock") {
          for (const { rule, context } of contexts)
            rule.ifBlock?.(node, context);
        } else if (
          wantsTags &&
          inAttribute === 0 &&
          node.type === "ExpressionTag"
        ) {
          for (const { rule, context } of contexts)
            rule.expressionTag?.(node, context);
        }
      },
      leave(node) {
        if (wantsTags && IN_ATTRIBUTE.has(node.type)) inAttribute--;
      },
    },
    markupVisitorKeys,
  );
  return diagnostics;
}
