import type { AST, Binding, Program, Scopes } from "svelte-ast";
import { walk } from "svelte-ast/walk";

// eslint-plugin-svelte's `svelte/no-navigation-without-resolve`: an
// internal URL goes through `resolve()` from `$app/paths`, so SvelteKit
// prefixes the base path and checks the route. It's checked from the
// syntax and svelte-ast's scopes, without types: a value is resolved
// when it starts with a `resolve()` or `asset()` call (aliases followed)
// and only a query string or fragment follows. A variable is followed to
// its initializer and each plain assignment, and all of them must
// resolve. What the plugin learns from types, it can't: a declaration
// annotated `ResolvedPathname` is taken at its word, and a value it
// can't follow, such as a call's result, is left alone. The plugin's
// `ignore*` options and its reading of `svelte.config.js` aren't here.

type Node = AST.SvelteNode;
type NodeOf<T extends Node["type"]> = Extract<Node, { type: T }>;
type Span = { start: number; end: number };
type Part = { text: string } | { expression: Node };

interface NavigationIssue {
  node: Span;
  message: string;
}

interface Context {
  scopes: Scopes;
  imports: Map<string, { source: string; imported: string }>;
  /** Where each name annotated `ResolvedPathname` is declared. */
  resolved: ReadonlySet<number>;
}

// `empty` stands apart from `bad`, since `goto("", { shallow: true })`
// keeps the current URL and needs no `resolve()`.
type Verdict = "ok" | "bad" | "unknown" | "empty";

const SCHEME = /^[a-z][a-z\d+.-]*:/i;
const isExternal = (url: string): boolean =>
  url.startsWith("//") || SCHEME.test(url);
const isSuffix = (url: string): boolean =>
  url.startsWith("?") || url.startsWith("#");

function span(node: Node): Span | undefined {
  const start: unknown = Reflect.get(node, "start");
  const end: unknown = Reflect.get(node, "end");
  return typeof start === "number" && typeof end === "number"
    ? { start, end }
    : undefined;
}

function collectImports(programs: readonly Program[]): Context["imports"] {
  const imports: Context["imports"] = new Map();
  for (const program of programs) {
    walk(program, {
      enter(node) {
        if (node.type !== "ImportDeclaration") return;
        if (typeof node.source.value !== "string") return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") continue;
          if (specifier.imported.type !== "Identifier") continue;
          imports.set(specifier.local.name, {
            source: node.source.value,
            imported: specifier.imported.name,
          });
        }
      },
    });
  }
  return imports;
}

const RESOLVED = /^:\s*ResolvedPathname\b/;

// Read from patterns too, since a destructured prop's annotation is a
// member of its pattern's type, not on its name.
function collectResolved(
  roots: readonly Node[],
  source: string,
): Context["resolved"] {
  const resolved = new Set<number>();
  if (!source.includes("ResolvedPathname")) return resolved;
  const isResolved = (type: Span | null | undefined) =>
    type != null && RESOLVED.test(source.slice(type.start, type.end));
  for (const root of roots) {
    walk(root, {
      enter(node) {
        if (node.type === "Identifier" && isResolved(node.typeAnnotation))
          resolved.add(node.start);
        if (node.type !== "ObjectPattern") return;
        const type = node.typeAnnotation?.typeAnnotation;
        if (type?.type !== "TSTypeLiteral") return;
        const keys = new Set(
          type.members.flatMap((member) =>
            member.type === "TSPropertySignature" &&
            member.key.type === "Identifier" &&
            isResolved(member.typeAnnotation)
              ? [member.key.name]
              : [],
          ),
        );
        for (const property of node.properties) {
          if (property.type !== "Property") continue;
          const { key, value } = property;
          if (key.type !== "Identifier" || !keys.has(key.name)) continue;
          const name = value.type === "AssignmentPattern" ? value.left : value;
          if (name.type === "Identifier") resolved.add(name.start);
        }
      },
    });
  }
  return resolved;
}

// Through aliases, since `const go = goto; go("/a")` navigates too.
function importedFrom(
  node: Node,
  context: Context,
  depth = 0,
): { source: string; imported: string } | null {
  if (node.type !== "Identifier" || depth > 4) return null;
  const binding = context.scopes.bindingOf(node);
  if (!binding) return null;
  if (binding.kind === "import") return context.imports.get(node.name) ?? null;
  const initial = binding.initial;
  return initial?.type === "Identifier"
    ? importedFrom(initial, context, depth + 1)
    : null;
}

function isResolveCall(node: Node, context: Context): boolean {
  if (node.type !== "CallExpression") return false;
  const found = importedFrom(node.callee, context);
  return (
    found?.source === "$app/paths" &&
    (found.imported === "resolve" || found.imported === "asset")
  );
}

function navigationCallee(node: Node, context: Context): string | null {
  if (node.type !== "CallExpression") return null;
  const found = importedFrom(node.callee, context);
  if (found?.source !== "$app/navigation") return null;
  return ["goto", "pushState", "replaceState"].includes(found.imported)
    ? found.imported
    : null;
}

function isWritten(reference: Binding["references"][number]): boolean {
  return (
    reference.writes ||
    (reference.store &&
      (reference.parent.type === "AssignmentExpression" ||
        reference.parent.type === "UpdateExpression"))
  );
}

// A variable's values: its initializer and the right side of each plain
// `=`. Any other write (`+=`, `++`, `bind:`, a `for` target) can't be
// followed, so there are none to give.
function followedValues(binding: Binding): Node[] | undefined {
  const values: Node[] = binding.initial ? [binding.initial] : [];
  for (const reference of binding.references) {
    if (!isWritten(reference)) continue;
    const { parent } = reference;
    if (parent.type !== "AssignmentExpression" || parent.operator !== "=") {
      return undefined;
    }
    values.push(parent.right);
  }
  return values;
}

// Whether every value `node` can hold starts with text `test` accepts:
// a literal, the left of a `+`, both arms of a `?:`, and each value of
// a variable, once each, so `url = url + "#top"` ends.
function startsWith(
  node: Node,
  test: (text: string) => boolean,
  context: Context,
  seen: ReadonlySet<Binding>,
): boolean {
  if (node.type === "Literal") {
    return typeof node.value === "string" && test(node.value);
  }
  if (node.type === "TemplateLiteral") {
    return test(node.quasis[0]?.value.cooked ?? "");
  }
  if (node.type === "BinaryExpression") {
    return node.operator === "+" && startsWith(node.left, test, context, seen);
  }
  if (node.type === "ConditionalExpression") {
    return (
      startsWith(node.consequent, test, context, seen) &&
      startsWith(node.alternate, test, context, seen)
    );
  }
  if (node.type !== "Identifier") return false;
  const binding = context.scopes.bindingOf(node);
  if (!binding || seen.has(binding)) return false;
  const values = followedValues(binding);
  const next = new Set(seen).add(binding);
  return (
    values !== undefined &&
    values.length > 0 &&
    values.every((value) => startsWith(value, test, context, next))
  );
}

function textVerdict(text: string): Verdict {
  if (text === "") return "empty";
  return isSuffix(text) || isExternal(text) ? "ok" : "bad";
}

function combine(verdicts: readonly Verdict[]): Verdict {
  if (verdicts.includes("bad")) return "bad";
  if (verdicts.every((v) => v === "empty")) return "empty";
  return verdicts.every((v) => v === "ok" || v === "empty") ? "ok" : "unknown";
}

// An attribute's or a template literal's parts: the first that isn't
// empty decides, and after a resolved expression only a query string
// or fragment may follow.
function classifyParts(
  parts: readonly Part[],
  context: Context,
  seen: ReadonlySet<Binding>,
): Verdict {
  const index = parts.findIndex((p) => !("text" in p) || p.text !== "");
  const first = parts[index];
  if (!first) return "empty";
  if ("text" in first) return textVerdict(first.text);
  const base = classify(first.expression, context, seen);
  if (base !== "ok") return base;
  const rest = parts.slice(index + 1);
  return rest.every((p) => !("text" in p) || p.text === "" || isSuffix(p.text))
    ? "ok"
    : "bad";
}

function templateParts(node: NodeOf<"TemplateLiteral">): Part[] {
  const parts: Part[] = [];
  for (const [i, quasi] of node.quasis.entries()) {
    parts.push({ text: quasi.value.cooked ?? "" });
    const expression = node.expressions[i];
    if (expression) parts.push({ expression });
  }
  return parts;
}

function classifyIdentifier(
  node: NodeOf<"Identifier">,
  context: Context,
  seen: ReadonlySet<Binding>,
): Verdict {
  if (node.name === "undefined") return "ok";
  const binding = context.scopes.bindingOf(node);
  if (!binding || seen.has(binding)) return "unknown";
  // A `ResolvedPathname` annotation says what types would: resolved.
  if (binding.node && context.resolved.has(binding.node.start)) return "ok";
  const values = followedValues(binding);
  if (!values || values.length === 0) return "bad";
  const next = new Set(seen).add(binding);
  return combine(values.map((value) => classify(value, context, next)));
}

function classify(
  node: Node,
  context: Context,
  seen: ReadonlySet<Binding>,
): Verdict {
  if (node.type === "Literal") {
    return typeof node.value === "string" ? textVerdict(node.value) : "unknown";
  }
  if (node.type === "TemplateLiteral") {
    return classifyParts(templateParts(node), context, seen);
  }
  if (node.type === "BinaryExpression") {
    if (node.operator !== "+") return "unknown";
    if (startsWith(node.left, isExternal, context, seen)) return "ok";
    const left = classify(node.left, context, seen);
    if (left === "empty") return classify(node.right, context, seen);
    if (left !== "ok") return left;
    return startsWith(node.right, isSuffix, context, seen) ? "ok" : "bad";
  }
  if (node.type === "ConditionalExpression") {
    return combine([
      classify(node.consequent, context, seen),
      classify(node.alternate, context, seen),
    ]);
  }
  if (node.type === "CallExpression") {
    return isResolveCall(node, context) ? "ok" : "unknown";
  }
  if (node.type === "Identifier") {
    return classifyIdentifier(node, context, seen);
  }
  return "unknown";
}

function propertyKey(property: NodeOf<"Property">): string | null {
  const { key } = property;
  if (key.type === "Identifier") return key.name;
  return key.type === "Literal" && typeof key.value === "string"
    ? key.value
    : null;
}

// `goto("", { shallow: true })` keeps the current URL, so it needs no
// `resolve()`. A spread or a computed key after `shallow` may set it
// again; an options variable is followed while nothing writes it.
function isShallowOptions(
  node: Node | undefined,
  context: Context,
  depth = 0,
): boolean {
  if (!node || depth > 4) return false;
  if (node.type === "Identifier") {
    const binding = context.scopes.bindingOf(node);
    if (!binding?.initial || binding.references.some(isWritten)) return false;
    return isShallowOptions(binding.initial, context, depth + 1);
  }
  if (node.type !== "ObjectExpression") return false;
  let shallow = false;
  for (const property of node.properties) {
    if (property.type !== "Property" || property.computed) {
      shallow = false;
    } else if (propertyKey(property) === "shallow") {
      shallow =
        property.value.type === "Literal" && property.value.value === true;
    }
  }
  return shallow;
}

function hasExternalRel(element: AST.RegularElement): boolean {
  const rel = element.attributes.find(
    (a): a is AST.Attribute =>
      a.type === "Attribute" && a.name.toLowerCase() === "rel",
  );
  if (!rel || rel.value === true) return false;
  const texts: string[] = [];
  const values = Array.isArray(rel.value) ? rel.value : [rel.value];
  for (const value of values) {
    if (value.type === "Text") {
      texts.push(value.data);
      continue;
    }
    const { expression } = value;
    if (expression.type === "Literal" && typeof expression.value === "string") {
      texts.push(expression.value);
    } else if (expression.type === "TemplateLiteral") {
      for (const quasi of expression.quasis) {
        texts.push(quasi.value.cooked ?? "");
      }
    }
  }
  return texts.join(" ").split(/\s+/).includes("external");
}

function checkHref(
  element: AST.RegularElement,
  context: Context,
  issues: NavigationIssue[],
): void {
  if (element.name.toLowerCase() !== "a") return;
  const href = element.attributes.find(
    (a): a is AST.Attribute =>
      a.type === "Attribute" && a.name.toLowerCase() === "href",
  );
  if (!href || href.value === true || hasExternalRel(element)) return;
  const verdict = Array.isArray(href.value)
    ? classifyParts(
        href.value.map((part) =>
          part.type === "Text"
            ? { text: part.data }
            : { expression: part.expression },
        ),
        context,
        new Set(),
      )
    : classify(href.value.expression, context, new Set());
  if (verdict !== "bad" && verdict !== "empty") return;
  const at = span(href);
  if (at) {
    issues.push({
      node: at,
      message: "Unexpected href link without resolve().",
    });
  }
}

function checkCall(
  node: Node,
  context: Context,
  issues: NavigationIssue[],
): void {
  if (node.type !== "CallExpression") return;
  const name = navigationCallee(node, context);
  const [url, options] = node.arguments;
  if (!name || !url || url.type === "SpreadElement") return;
  const verdict = classify(url, context, new Set());
  const bad =
    verdict === "bad" ||
    (name === "goto" &&
      verdict === "empty" &&
      !isShallowOptions(options, context));
  const at = span(url);
  if (bad && at) {
    issues.push({
      node: at,
      message: `Unexpected ${name}() call without resolve().`,
    });
  }
}

export function navigationIssues(
  ast: AST.Root,
  scopes: Scopes,
  source: string,
): NavigationIssue[] {
  const programs: Program[] = [];
  if (ast.module?.content) programs.push(ast.module.content);
  if (ast.instance?.content) programs.push(ast.instance.content);
  const context: Context = {
    scopes,
    imports: collectImports(programs),
    resolved: collectResolved([...programs, ast.fragment], source),
  };
  const issues: NavigationIssue[] = [];
  for (const program of programs) {
    walk(program, {
      enter(node) {
        checkCall(node, context, issues);
      },
    });
  }
  // Every key, not just the markup's: a handler such as
  // `onclick={() => goto("/a")}` navigates from an attribute's expression.
  walk(ast.fragment, {
    enter(node) {
      checkCall(node, context, issues);
      if (node.type === "RegularElement") checkHref(node, context, issues);
    },
  });
  return issues;
}
