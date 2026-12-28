import type { AST, Binding, Reference, Scopes } from "svelte-ast";
import { SKIP, walk } from "svelte-ast/walk";

// Outside runes mode, Svelte reruns a `$:` statement or a markup
// expression only when a name written in it changes. A prop that a
// local function reads isn't such a name, so `$: label = labelOf(item)`
// keeps the old label when only `itemToString` changes. Runes track
// reads at run time, so this is legacy mode only.

type Node = AST.SvelteNode;
type Site = Exclude<Node, AST.Fragment>;
type Labeled = Extract<Node, { type: "LabeledStatement" }>;

interface HiddenInputs {
  site: Site;
  names: string[];
}

const isFunction = (node: Node): boolean =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration";

// Its reads aren't the expression's, since it runs later: a handler, a
// returned function, `setTimeout`'s callback. A method's, as in
// `items.map((i) => f(i))`, runs now, so it counts.
function runsLater(node: Node, parent: Node | null): boolean {
  if (!isFunction(node) || !parent) return false;
  if (parent.type === "CallExpression") {
    return parent.callee !== node && parent.callee.type === "Identifier";
  }
  return (
    parent.type === "Property" ||
    parent.type === "ReturnStatement" ||
    parent.type === "ArrowFunctionExpression" ||
    parent.type === "ExpressionTag"
  );
}

type ExpressionSite = Extract<
  Node,
  {
    type:
      | "ExpressionTag"
      | "HtmlTag"
      | "RenderTag"
      | "SpreadAttribute"
      | "EachBlock"
      | "KeyBlock"
      | "AwaitBlock"
      | "ClassDirective"
      | "UseDirective";
  }
>;

const EXPRESSION_SITES = new Set<string>([
  "ExpressionTag",
  "HtmlTag",
  "RenderTag",
  "SpreadAttribute",
  "EachBlock",
  "KeyBlock",
  "AwaitBlock",
  "ClassDirective",
  "UseDirective",
]);

const isExpressionSite = (node: Node): node is ExpressionSite =>
  EXPRESSION_SITES.has(node.type);

function siteOf(node: Node): Site | null {
  if (node.type === "ConstTag") return node.declaration;
  if (node.type === "IfBlock") return node.test;
  return isExpressionSite(node) ? node.expression : null;
}

const isHandler = (node: Node, parent: Node | null): boolean =>
  node.type === "Attribute" &&
  node.name.startsWith("on") &&
  (parent?.type === "RegularElement" || parent?.type === "SvelteElement");

export function hiddenInputs(ast: AST.Root, scopes: Scopes): HiddenInputs[] {
  const instance = ast.instance?.content;
  if (!instance) return [];
  const references = new Map<Node, Reference>();
  const functions = new Map<Binding, Node>();
  const inputs = new Set<Binding>();
  for (const binding of scopes.instance.declarations.values()) {
    for (const reference of binding.references) {
      references.set(reference.node, reference);
    }
    const { initial, kind } = binding;
    if (
      initial &&
      isFunction(initial) &&
      (kind === "function" || kind === "const")
    ) {
      functions.set(binding, initial);
    }
    if (kind === "reactive" || (binding.prop !== null && kind === "let")) {
      inputs.add(binding);
    }
  }
  const reactive = instance.body.filter(
    (node): node is Labeled =>
      node.type === "LabeledStatement" && node.label.name === "$",
  );
  for (const statement of reactive) {
    walk(statement.body, {
      enter(node) {
        const reference = references.get(node);
        if (reference?.writes && reference.binding) {
          inputs.add(reference.binding);
        }
      },
    });
  }

  function readsOf(root: Node): { names: Set<string>; calls: Set<Binding> } {
    const names = new Set<string>();
    const calls = new Set<Binding>();
    walk(root, {
      enter(node, parent) {
        if (node !== root && runsLater(node, parent)) return SKIP;
        const reference = references.get(node);
        const binding = reference?.binding;
        if (!reference?.reads || !binding) return undefined;
        if (functions.has(binding)) {
          if (parent?.type === "CallExpression") calls.add(binding);
        } else if (reference.store) {
          names.add(`$${binding.name}`);
        } else if (inputs.has(binding)) {
          names.add(binding.name);
        }
        return undefined;
      },
    });
    return { names, calls };
  }

  // Each function is followed once, so mutual recursion ends.
  function readsOfCalls(calls: Set<Binding>, seen: Set<Binding>): Set<string> {
    const names = new Set<string>();
    for (const call of calls) {
      const body = functions.get(call);
      if (!body || seen.has(call)) continue;
      seen.add(call);
      const reads = readsOf(body);
      for (const name of reads.names) names.add(name);
      for (const name of readsOfCalls(reads.calls, seen)) names.add(name);
    }
    return names;
  }

  function namesIn(root: Node): Set<string> {
    const names = new Set<string>();
    walk(root, {
      enter(node) {
        const binding = references.get(node)?.binding;
        if (binding) {
          names.add(`${references.get(node)?.store ? "$" : ""}${binding.name}`);
        }
      },
    });
    return names;
  }

  const found: HiddenInputs[] = [];
  function check(site: Site): void {
    const named = namesIn(site);
    const hidden = readsOfCalls(readsOf(site).calls, new Set());
    const names = [...hidden].filter((name) => !named.has(name));
    if (names.length > 0) found.push({ site, names });
  }

  for (const statement of reactive) {
    if (statement.body.type !== "ExpressionStatement") continue;
    const { expression } = statement.body;
    if (expression.type === "AssignmentExpression") {
      check(expression);
    } else if (expression.type === "CallExpression") {
      // The call may be meant to run less often than its inputs change.
      for (const argument of expression.arguments) check(argument);
    }
  }
  walk(ast.fragment, {
    enter(node, parent) {
      // A handler runs at the event, so it reads the inputs as they are
      // then. A callback a component takes may run as it renders, so
      // it counts.
      if (node.type === "OnDirective" || isHandler(node, parent)) return SKIP;
      const site = siteOf(node);
      if (site) check(site);
      return undefined;
    },
  });
  return found;
}
