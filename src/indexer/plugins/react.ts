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

/**
 * Module specifiers that mean a file is React code: `react`, `react-dom`,
 * `react/jsx-runtime`, Preact, Next.js, and `@scope/react-*` or `…/react`
 * bindings such as `@tanstack/react-query`.
 */
const REACT_MODULE = /^(react|preact|next)($|[/-])|^@[^/]+\/react|\/react($|[/-])/;

/** Role metadata a plugin attaches to a symbol. */
export interface SymbolRoleInfo {
  role: SymbolRole;
  uses?: string[];
}

/** React's hook naming rule: `use` followed by an uppercase letter or digit. */
function isHookName(name: string): boolean {
  return /^use[A-Z0-9]/.test(name);
}

export function isComponentName(name: string): boolean {
  return /^[A-Z]/.test(name);
}

/**
 * What a file's imports and contents say about React, computed once per file.
 * Roles that names alone would suggest (a `useX` hook, a class extending
 * `Component`) are only assigned when the file is React code.
 */
export interface ReactFileContext {
  /** The file imports a React module, creates elements, or uses a project hook. */
  isReact: boolean;
  /** Local name → imported name, for names imported from React modules. */
  reactImports: ReadonlyMap<string, string>;
  /** Local names bound to a whole React module (`import React`, `import * as R`). */
  reactNamespaces: ReadonlySet<string>;
  /** Local name → imported name, for named imports from project modules. */
  projectImports: ReadonlyMap<string, string>;
}

/** Relative (`./x`) or path-alias (`@/x`, `~/x`, `#/x`) imports: the project's own modules. */
function isProjectSpecifier(specifier: string): boolean {
  return specifier.startsWith(".") || /^[@~#]\//.test(specifier);
}

export function analyzeReactFile(sourceFile: ts.SourceFile): ReactFileContext {
  const reactImports = new Map<string, string>();
  const reactNamespaces = new Set<string>();
  const projectImports = new Map<string, string>();
  let importsReact = false;

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    const fromReact = REACT_MODULE.test(specifier);
    importsReact ||= fromReact;
    if (!clause) continue;
    if (fromReact) {
      if (clause.name) reactNamespaces.add(clause.name.text);
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
        reactNamespaces.add(clause.namedBindings.name.text);
      }
    }
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      const target = fromReact ? reactImports : isProjectSpecifier(specifier) ? projectImports : undefined;
      for (const element of clause.namedBindings.elements) {
        target?.set(element.name.text, (element.propertyName ?? element.name).text);
      }
    }
  }

  const callsProjectHook = (node: ts.Node): boolean =>
    (ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      isHookName(node.expression.text) &&
      projectImports.has(node.expression.text)) ||
    (ts.forEachChild(node, callsProjectHook) ?? false);

  return {
    isReact: importsReact || rendersElements(sourceFile) || callsProjectHook(sourceFile),
    reactImports,
    reactNamespaces,
    projectImports,
  };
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
  /** The innermost wrapped expression, or `expr` itself when it isn't wrapped. */
  inner: ts.Expression;
  /** How many wrapper calls were peeled off: 0 unwrapped, 2 for `memo(forwardRef(...))`. */
  depth: number;
}

/** Peel `memo(...)`, `forwardRef(...)` and nested or `React.`-prefixed combinations. */
export function unwrapComponentWrapper(expr: ts.Expression): ComponentWrapper {
  let inner: ts.Expression = expr;
  let depth = 0;
  while (ts.isCallExpression(inner)) {
    const callee = getCalleeName(inner.expression);
    const firstArg = inner.arguments[0];
    if (!callee || !COMPONENT_WRAPPERS.has(callee) || !firstArg) break;
    depth += 1;
    inner = firstArg;
  }
  return depth > 0 ? { inner, depth } : { inner: expr, depth: 0 };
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

/**
 * Hooks called anywhere in `node`, in first-call order, deduplicated. A hook
 * imported under another name (`useAuth as useSession`) is listed under the
 * name it is exported as, so it matches the hook symbol it links to.
 */
function collectHookCalls(node: ts.Node, ctx: ReactFileContext): string[] {
  const hooks = new Set<string>();
  function walk(n: ts.Node): void {
    if (ts.isCallExpression(n)) {
      const name = getCalleeName(n.expression);
      if (name && (isHookName(name) || name === "use")) {
        hooks.add(ctx.projectImports.get(name) ?? ctx.reactImports.get(name) ?? name);
      }
    }
    ts.forEachChild(n, walk);
  }
  walk(node);
  return [...hooks];
}

function withUses(role: SymbolRole, body: ts.Node, ctx: ReactFileContext): SymbolRoleInfo {
  const uses = collectHookCalls(body, ctx);
  return uses.length > 0 ? { role, uses } : { role };
}

/**
 * Role of a function-like symbol: a hook if it follows the hook naming rule
 * in a React file, a component if it is capitalized and either creates
 * elements or is wrapped in `memo`/`forwardRef`.
 */
export function detectFunctionRole(
  name: string,
  fn: ts.Node,
  wrapped: boolean,
  ctx: ReactFileContext,
): SymbolRoleInfo | undefined {
  if (isHookName(name)) return ctx.isReact ? withUses("hook", fn, ctx) : undefined;
  if (isComponentName(name) && (wrapped || rendersElements(fn))) return withUses("component", fn, ctx);
  return undefined;
}

/** Role of `const Name = memo(Impl)`: a component, if capitalized. */
export function detectWrappedReferenceRole(name: string): SymbolRoleInfo | undefined {
  return isComponentName(name) ? { role: "component" } : undefined;
}

/**
 * Whether a class extends React's `Component`/`PureComponent`: imported from
 * React (`import { Component } from "react"`) or reached through a React
 * namespace (`React.Component`). A project's own `Component` base class
 * doesn't count.
 */
export function isComponentClass(node: ts.ClassLikeDeclaration, ctx: ReactFileContext): boolean {
  for (const clause of node.heritageClauses ?? []) {
    if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
    for (const type of clause.types) {
      const expr = type.expression;
      const base = ts.isIdentifier(expr)
        ? ctx.reactImports.get(expr.text)
        : ts.isPropertyAccessExpression(expr) &&
            ts.isIdentifier(expr.expression) &&
            (expr.expression.text === "React" || ctx.reactNamespaces.has(expr.expression.text))
          ? expr.name.text
          : undefined;
      if (base && COMPONENT_BASE_CLASSES.has(base)) return true;
    }
  }
  return false;
}

export function detectClassRole(
  node: ts.ClassLikeDeclaration,
  ctx: ReactFileContext,
): SymbolRoleInfo | undefined {
  return isComponentClass(node, ctx) ? { role: "component" } : undefined;
}

/**
 * Links `from` to the symbols named `to` that have `targetRole`, as the
 * file's imports resolve that name. Returns whether any target was found.
 */
export type RoleLinker = (
  from: string,
  to: string,
  kind: DependencyEdgeKind,
  targetRole: SymbolRole,
) => boolean;

/** Edges for a JSX tag (`<Foo>`, `<Ctx.Provider>`, `<Ctx>`) or `createElement(Foo)`. */
function linkElement(tag: ts.Node, from: string, link: RoleLinker): void {
  if (ts.isIdentifier(tag)) {
    // Lowercase tags are intrinsic elements (<div>), not components.
    if (!isComponentName(tag.text)) return;
    // React 19 lets a context be rendered directly as its provider; a tag
    // that is a component is never also read as a same-named context.
    if (!link(from, tag.text, "renders", "component")) {
      link(from, tag.text, "provides", "context");
    }
    return;
  }
  if (ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.expression)) {
    if (tag.name.text === "Provider") link(from, tag.expression.text, "provides", "context");
    else if (tag.name.text === "Consumer") link(from, tag.expression.text, "consumes", "context");
  }
}

/**
 * React element and context edges for a single AST node (the caller walks
 * the tree). `renderFrom` receives element edges; inside class components it
 * is the class, so JSX in `render()` belongs to the component. Hook calls are
 * ordinary calls: see callEdgeKind.
 */
export function linkReactNode(
  node: ts.Node,
  from: string,
  renderFrom: string,
  link: RoleLinker,
): void {
  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
    linkElement(node.tagName, renderFrom, link);
    return;
  }
  if (!ts.isCallExpression(node)) return;

  const callee = getCalleeName(node.expression);
  const firstArg = node.arguments[0];
  if (!callee || !firstArg || !ts.isIdentifier(firstArg)) return;
  if (CONTEXT_READERS.has(callee)) link(from, firstArg.text, "consumes", "context");
  else if (callee === "createElement") linkElement(firstArg, renderFrom, link);
  // `memo(Impl)`: the wrapper renders the component it wraps.
  else if (COMPONENT_WRAPPERS.has(callee)) link(from, firstArg.text, "renders", "component");
}

/** Kind of the edge for a call to `target`: calling a hook is using it. */
export function callEdgeKind(target: { role?: SymbolRole | undefined }): DependencyEdgeKind {
  return target.role === "hook" ? "uses" : "calls";
}
