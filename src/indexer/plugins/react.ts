// react.ts — React detection for the TypeScript plugin. Syntax only: it reads
// the same AST the plugin already parsed, assigns framework roles to symbols
// (component / hook / context) and emits React edges (renders / uses /
// provides / consumes). React is a set of patterns inside TS/JS files, not a
// language, so it lives here rather than as a separate LanguagePlugin.

import ts from "typescript";

import type { DependencyEdgeKind, SymbolRole } from "../types.js";

const COMPONENT_WRAPPERS = new Set(["memo", "forwardRef"]);
const COMPONENT_BASE_CLASSES = new Set(["Component", "PureComponent"]);
const CONTEXT_READERS = new Set(["useContext", "use"]);

/** Role metadata a plugin attaches to a symbol. */
export interface SymbolRoleInfo {
  role: SymbolRole;
  uses?: string[];
}

/** React's hook naming rule: `use` followed by an uppercase letter or digit. */
function isHookName(name: string): boolean {
  return /^use[A-Z0-9]/.test(name);
}

function isComponentName(name: string): boolean {
  return /^[A-Z]/.test(name);
}

/**
 * Name of the function being called, for `foo(...)` and `React.foo(...)`.
 * Returns undefined for other callee shapes (`a.b.c()`, `fn()()`, ...).
 */
function getCalleeName(expr: ts.LeftHandSideExpression): string | undefined {
  if (ts.isIdentifier(expr)) return expr.text;
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "React"
  ) {
    return expr.name.text;
  }
  return undefined;
}

export interface ComponentWrapper {
  /** The innermost wrapped expression: a function, or an identifier (`memo(Impl)`). */
  inner: ts.Expression;
  /** How many wrapper calls were peeled off (`memo(forwardRef(...))` is 2). */
  depth: number;
}

/**
 * Peel `memo(...)`, `forwardRef(...)` and nested or `React.`-prefixed
 * combinations. Returns undefined when `expr` is not such a wrapper call.
 */
export function unwrapComponentWrapper(expr: ts.Expression): ComponentWrapper | undefined {
  let current: ts.Expression = expr;
  let depth = 0;
  while (ts.isCallExpression(current)) {
    const callee = getCalleeName(current.expression);
    const firstArg = current.arguments[0];
    if (!callee || !COMPONENT_WRAPPERS.has(callee) || !firstArg) return undefined;
    depth += 1;
    current = firstArg;
  }
  return depth > 0 ? { inner: current, depth } : undefined;
}

export function isCreateContextCall(expr: ts.Expression): boolean {
  return ts.isCallExpression(expr) && getCalleeName(expr.expression) === "createContext";
}

/** Whether `node` creates React elements: JSX, or `createElement(...)` calls. */
function rendersElements(node: ts.Node): boolean {
  if (
    ts.isJsxElement(node) ||
    ts.isJsxSelfClosingElement(node) ||
    ts.isJsxFragment(node) ||
    (ts.isCallExpression(node) && getCalleeName(node.expression) === "createElement")
  ) {
    return true;
  }
  return ts.forEachChild(node, rendersElements) ?? false;
}

/** Hook names called anywhere in `node`, in first-call order, deduplicated. */
function collectHookCalls(node: ts.Node): string[] {
  const hooks: string[] = [];
  const seen = new Set<string>();
  function walk(n: ts.Node): void {
    if (ts.isCallExpression(n)) {
      const name = getCalleeName(n.expression);
      if (name && (isHookName(name) || name === "use") && !seen.has(name)) {
        seen.add(name);
        hooks.push(name);
      }
    }
    ts.forEachChild(n, walk);
  }
  walk(node);
  return hooks;
}

function withUses(role: SymbolRole, body: ts.Node): SymbolRoleInfo {
  const uses = collectHookCalls(body);
  return uses.length > 0 ? { role, uses } : { role };
}

/**
 * Role of a function-like symbol: a hook if it follows the hook naming rule,
 * a component if it is capitalized and either creates elements or is wrapped
 * in `memo`/`forwardRef`.
 */
export function detectFunctionRole(
  name: string,
  fn: ts.Node,
  wrapped: boolean,
): SymbolRoleInfo | undefined {
  if (isHookName(name)) return withUses("hook", fn);
  if (isComponentName(name) && (wrapped || rendersElements(fn))) return withUses("component", fn);
  return undefined;
}

/** Role of a class: a component if it extends `Component`/`PureComponent`. */
export function detectClassRole(node: ts.ClassLikeDeclaration): SymbolRoleInfo | undefined {
  for (const clause of node.heritageClauses ?? []) {
    if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
    for (const type of clause.types) {
      const expr = type.expression;
      const base = ts.isIdentifier(expr)
        ? expr.text
        : ts.isPropertyAccessExpression(expr)
          ? expr.name.text
          : undefined;
      if (base && COMPONENT_BASE_CLASSES.has(base)) return { role: "component" };
    }
  }
  return undefined;
}

/** Links `from` to every symbol named `to` that has `targetRole`. */
export type RoleLinker = (
  from: string,
  to: string,
  kind: DependencyEdgeKind,
  targetRole: SymbolRole,
) => void;

/** Edges for a JSX tag (`<Foo>`, `<Ctx.Provider>`, `<Ctx>`) or `createElement(Foo)`. */
function linkElement(tag: ts.Node, from: string, link: RoleLinker): void {
  if (ts.isIdentifier(tag)) {
    // Lowercase tags are intrinsic elements (<div>), not components.
    if (!isComponentName(tag.text)) return;
    link(from, tag.text, "renders", "component");
    // React 19 lets a context be rendered directly as its provider.
    link(from, tag.text, "provides", "context");
    return;
  }
  if (ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.expression)) {
    if (tag.name.text === "Provider") link(from, tag.expression.text, "provides", "context");
    else if (tag.name.text === "Consumer") link(from, tag.expression.text, "consumes", "context");
  }
}

/**
 * React edges for a single AST node (the caller walks the tree). `renderFrom`
 * receives element edges; inside class components it is the class, so JSX in
 * `render()` belongs to the component. Returns true for a hook call, whose
 * `uses` edge replaces the plain `calls` edge the caller would otherwise add.
 */
export function linkReactNode(
  node: ts.Node,
  from: string,
  renderFrom: string,
  link: RoleLinker,
): boolean {
  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
    linkElement(node.tagName, renderFrom, link);
    return false;
  }
  if (!ts.isCallExpression(node)) return false;

  const callee = getCalleeName(node.expression);
  if (!callee) return false;
  const firstArg = node.arguments[0];
  if (firstArg && ts.isIdentifier(firstArg)) {
    if (CONTEXT_READERS.has(callee)) link(from, firstArg.text, "consumes", "context");
    else if (callee === "createElement") linkElement(firstArg, renderFrom, link);
  }
  if (ts.isIdentifier(node.expression) && isHookName(callee)) {
    link(from, callee, "uses", "hook");
    return true;
  }
  return false;
}
