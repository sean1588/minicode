// react.ts — React detection for the TypeScript plugin. Syntax only: it reads
// the same AST the plugin already parsed, assigns framework roles to symbols
// (component / hook / context / route / store) and emits React edges
// (renders / uses / provides / consumes). React is a set of patterns inside
// TS/JS files, not a language, so it lives here rather than as a separate
// LanguagePlugin.

import ts from "typescript";

import type { DependencyEdgeKind, SymbolRole } from "../types.js";

/** Wrappers whose result is a component: `memo(X)`, `forwardRef(fn)`, MobX `observer(X)`. */
const COMPONENT_WRAPPERS = new Set(["memo", "forwardRef", "observer"]);
/** Code-splitting loaders: `lazy(() => import("./X"))`, Next.js `dynamic`, `@loadable/component`. */
const LAZY_LOADERS = new Set(["lazy", "dynamic", "loadable"]);
const COMPONENT_BASE_CLASSES = new Set(["Component", "PureComponent"]);
const CONTEXT_READERS = new Set(["useContext", "use"]);

/** Router packages whose `<Route>` and route objects declare routes. */
const ROUTER_MODULE = /^(react-router|react-router-dom|@remix-run\/react|@tanstack\/react-router)($|\/)/;
/** Router functions that take an array of route objects. */
const ROUTE_CONFIG_FUNCTIONS = new Set([
  "createBrowserRouter",
  "createHashRouter",
  "createMemoryRouter",
  "createStaticRouter",
  "useRoutes",
]);

/** State libraries whose factories create stores. */
const STATE_MODULE = /^(zustand|jotai|recoil|@reduxjs\/toolkit|redux|valtio)($|\/)/;
/** Store factories by imported name: Zustand, Jotai, Recoil, Redux Toolkit, Redux, Valtio. */
const STORE_FACTORIES = new Set([
  "create",
  "createStore",
  "createWithEqualityFn",
  "atom",
  "atomWithStorage",
  "atomWithReset",
  "atomWithReducer",
  "atomFamily",
  "selector",
  "selectorFamily",
  "createSlice",
  "configureStore",
  "proxy",
]);

/** CSS-in-JS packages that export a `styled` API. */
const STYLED_MODULE = /^(styled-components|@emotion\/styled|@mui\/(material|system)|@linaria\/react|goober)($|\/)/;

/** Module directives that move code between server and client. */
const DIRECTIVES = new Set(["use client", "use server"]);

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

function isFunctionLike(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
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
  /** Local name → imported name, for imports from router packages. */
  routerImports: ReadonlyMap<string, string>;
  /** Local name → imported name, for imports from state libraries. */
  stateImports: ReadonlyMap<string, string>;
  /** Local names of a CSS-in-JS `styled` API. */
  styledNames: ReadonlySet<string>;
  /** `use client` or `use server`, when the file opens with that directive. */
  directive?: string;
}

/** Relative (`./x`) or path-alias (`@/x`, `~/x`, `#/x`) imports: the project's own modules. */
function isProjectSpecifier(specifier: string): boolean {
  return specifier.startsWith(".") || /^[@~#]\//.test(specifier);
}

/** The directive (`use client`, `use server`) in a file's or function body's prologue. */
function findDirective(statements: readonly ts.Statement[]): string | undefined {
  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) return undefined;
    if (DIRECTIVES.has(statement.expression.text)) return statement.expression.text;
  }
  return undefined;
}

/** `"use server"` at the top of a function body: an inline server action. */
export function functionDirective(fn: ts.Node): string | undefined {
  const body = (fn as { body?: ts.Node }).body;
  return body && ts.isBlock(body) ? findDirective(body.statements) : undefined;
}

export function analyzeReactFile(sourceFile: ts.SourceFile): ReactFileContext {
  const reactImports = new Map<string, string>();
  const reactNamespaces = new Set<string>();
  const projectImports = new Map<string, string>();
  const routerImports = new Map<string, string>();
  const stateImports = new Map<string, string>();
  const styledNames = new Set<string>();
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
    const fromStyled = STYLED_MODULE.test(specifier);
    if (fromStyled && clause.name) styledNames.add(clause.name.text);
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      const targets = [
        fromReact ? reactImports : isProjectSpecifier(specifier) ? projectImports : undefined,
        ROUTER_MODULE.test(specifier) ? routerImports : undefined,
        STATE_MODULE.test(specifier) ? stateImports : undefined,
      ];
      for (const element of clause.namedBindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        for (const target of targets) target?.set(element.name.text, imported);
        if (fromStyled && imported === "styled") styledNames.add(element.name.text);
      }
    }
  }

  const callsProjectHook = (node: ts.Node): boolean =>
    (ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      isHookName(node.expression.text) &&
      projectImports.has(node.expression.text)) ||
    (ts.forEachChild(node, callsProjectHook) ?? false);

  const directive = findDirective(sourceFile.statements);
  return {
    isReact: importsReact || rendersElements(sourceFile) || callsProjectHook(sourceFile),
    reactImports,
    reactNamespaces,
    projectImports,
    routerImports,
    stateImports,
    styledNames,
    ...(directive && { directive }),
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

/** Higher-order components by naming convention: `withRouter(X)`, `connect(...)(X)`. */
function isHocName(name: string): boolean {
  return /^with[A-Z]/.test(name) || name === "connect";
}

/**
 * The component a single wrapper call wraps: the first argument of
 * `memo(X)`, `forwardRef(fn)`, `observer(X)`, `withRouter(X)`, or of a
 * curried HOC such as `connect(mapState)(X)` and `withStyles(styles)(X)`.
 * `generic` marks HOCs known only by name, whose argument must look like a
 * component for the call to count.
 */
function wrapperCallArgument(call: ts.CallExpression): { arg: ts.Expression; generic: boolean } | undefined {
  const arg = call.arguments[0];
  if (!arg) return undefined;
  const callee = getCalleeName(call.expression);
  if (callee && COMPONENT_WRAPPERS.has(callee)) return { arg, generic: false };
  if (callee && callee !== "connect" && isHocName(callee)) return { arg, generic: true };
  if (ts.isCallExpression(call.expression)) {
    const outer = getCalleeName(call.expression.expression);
    if (outer && isHocName(outer)) return { arg, generic: true };
  }
  return undefined;
}

function looksLikeComponent(expr: ts.Expression): boolean {
  return isFunctionLike(expr) || ts.isClassExpression(expr) || (ts.isIdentifier(expr) && isComponentName(expr.text));
}

/**
 * Peel component wrappers: `memo(...)`, `forwardRef(...)`, `observer(...)`,
 * HOCs (`withX(...)`, `connect(...)(...)`) and nested or `React.`-prefixed
 * combinations. A chain with a HOC only counts when what it wraps is a
 * function, a class or a capitalized name, so `withDefaults(config)` isn't
 * mistaken for a component.
 */
export function unwrapComponentWrapper(expr: ts.Expression): ComponentWrapper {
  let inner: ts.Expression = expr;
  let depth = 0;
  let generic = false;
  while (ts.isCallExpression(inner)) {
    const wrapped = wrapperCallArgument(inner);
    if (!wrapped) break;
    generic ||= wrapped.generic;
    depth += 1;
    inner = wrapped.arg;
  }
  if (depth === 0 || (generic && !looksLikeComponent(inner))) return { inner: expr, depth: 0 };
  return { inner, depth };
}

/**
 * `lazy(() => import("./X"))` and other code-splitting loaders: the module
 * specifier, and the export the loader picks (`default` unless a `.then`
 * callback picks a named one: `.then((m) => ({ default: m.Chart }))`).
 */
export function lazyComponentImport(expr: ts.Expression): { specifier: string; exportName: string } | undefined {
  if (!ts.isCallExpression(expr)) return undefined;
  const callee = getCalleeName(expr.expression);
  const loader = expr.arguments[0];
  if (!callee || !LAZY_LOADERS.has(callee) || !loader || !isFunctionLike(loader)) return undefined;
  return findDynamicImport(loader);
}

/** The first `import("...")` in `node`, with the named export a `.then` picks, if any. */
export function findDynamicImport(node: ts.Node): { specifier: string; exportName: string } | undefined {
  let found: { specifier: string; exportName: string } | undefined;
  function walk(n: ts.Node): void {
    if (found) return;
    if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments[0] &&
      ts.isStringLiteralLike(n.arguments[0])
    ) {
      found = { specifier: n.arguments[0].text, exportName: "default" };
      return;
    }
    ts.forEachChild(n, walk);
  }
  walk(node);
  if (!found) return undefined;
  // `import("./m").then((m) => ({ default: m.Chart }))`.
  let picked: string | undefined;
  function findPick(n: ts.Node): void {
    if (picked) return;
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      isComponentName(n.name.text) &&
      n.parent &&
      !ts.isCallExpression(n.parent)
    ) {
      picked = n.name.text;
      return;
    }
    ts.forEachChild(n, findPick);
  }
  ts.forEachChild(node, findPick);
  return { specifier: found.specifier, exportName: picked ?? found.exportName };
}

/**
 * A CSS-in-JS styled component: `styled.button\`...\``, `styled(Link)\`...\``,
 * `styled.div.attrs(...)\`...\``, or the object form `styled.div({...})`.
 * `base` is the component it styles, when it styles one.
 */
export function styledComponent(
  expr: ts.Expression,
  ctx: ReactFileContext,
): { base?: string } | undefined {
  if (ctx.styledNames.size === 0) return undefined;
  let tag: ts.Expression;
  if (ts.isTaggedTemplateExpression(expr)) tag = expr.tag;
  else if (ts.isCallExpression(expr)) tag = expr.expression;
  else return undefined;
  while (
    ts.isCallExpression(tag) &&
    ts.isPropertyAccessExpression(tag.expression) &&
    (tag.expression.name.text === "attrs" || tag.expression.name.text === "withConfig")
  ) {
    tag = tag.expression.expression;
  }
  if (ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.expression) && ctx.styledNames.has(tag.expression.text)) {
    return {};
  }
  if (ts.isCallExpression(tag) && ts.isIdentifier(tag.expression) && ctx.styledNames.has(tag.expression.text)) {
    const base = tag.arguments[0];
    return base && ts.isIdentifier(base) && isComponentName(base.text) ? { base: base.text } : {};
  }
  return undefined;
}

/**
 * A state store: a Zustand, Jotai, Recoil, Redux Toolkit, Redux or Valtio
 * factory call imported from that library (`create(...)`, the curried
 * `create<State>()(...)`, `atom(...)`, `createSlice(...)`, ...).
 */
export function isStoreFactoryCall(expr: ts.Expression, ctx: ReactFileContext): boolean {
  if (!ts.isCallExpression(expr) || ctx.stateImports.size === 0) return false;
  const factoryName = (callee: ts.Expression): string | undefined =>
    ts.isIdentifier(callee) ? ctx.stateImports.get(callee.text) : undefined;
  const name = factoryName(expr.expression) ??
    (ts.isCallExpression(expr.expression) ? factoryName(expr.expression.expression) : undefined);
  return name !== undefined && STORE_FACTORIES.has(name);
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

/** `children`, `props.children`, `this.props.children`, or a choice involving them. */
function isChildrenExpression(expr: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) {
    return isChildrenExpression(expr.expression);
  }
  if (ts.isIdentifier(expr)) return expr.text === "children";
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text === "children";
  if (ts.isBinaryExpression(expr)) return isChildrenExpression(expr.left) || isChildrenExpression(expr.right);
  if (ts.isConditionalExpression(expr)) return isChildrenExpression(expr.whenTrue) || isChildrenExpression(expr.whenFalse);
  return false;
}

/**
 * Whether a function returns its children without creating elements, like a
 * gate (`return allowed ? children : null`). Nested functions don't count.
 */
function returnsChildren(fn: ts.Node): boolean {
  const body = (fn as { body?: ts.Node }).body;
  if (!body) return false;
  if (!ts.isBlock(body)) return ts.isExpression(body) && isChildrenExpression(body);
  let found = false;
  function walk(n: ts.Node): void {
    if (found || ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression && isChildrenExpression(n.expression)) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  }
  ts.forEachChild(body, walk);
  return found;
}

/**
 * Role of a function-like symbol: a hook if it follows the hook naming rule
 * in a React file, a component if it is capitalized and either creates
 * elements, is wrapped in a component wrapper, or (in a React file) returns
 * its children.
 */
export function detectFunctionRole(
  name: string,
  fn: ts.Node,
  wrapped: boolean,
  ctx: ReactFileContext,
): SymbolRoleInfo | undefined {
  if (isHookName(name)) return ctx.isReact ? withUses("hook", fn, ctx) : undefined;
  if (isComponentName(name) && (wrapped || rendersElements(fn) || (ctx.isReact && returnsChildren(fn)))) {
    return withUses("component", fn, ctx);
  }
  return undefined;
}

/** Role of `const Name = memo(Impl)`, a lazy or a styled component: a component, if capitalized. */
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

  // `memo(Impl)`, `withRouter(Impl)`, `connect(...)(Impl)`: the wrapper renders what it wraps.
  const wrapped = wrapperCallArgument(node);
  if (wrapped && ts.isIdentifier(wrapped.arg) && isComponentName(wrapped.arg.text)) {
    link(from, wrapped.arg.text, "renders", "component");
    return;
  }
  const callee = getCalleeName(node.expression);
  const firstArg = node.arguments[0];
  if (!callee || !firstArg || !ts.isIdentifier(firstArg)) return;
  if (CONTEXT_READERS.has(callee)) link(from, firstArg.text, "consumes", "context");
  else if (callee === "createElement") linkElement(firstArg, renderFrom, link);
}

/**
 * Kind of the edge for a call to `target`: calling a hook is using it, and
 * calling a store (a Zustand `useBearStore()`) is reading it.
 */
export function callEdgeKind(target: { role?: SymbolRole | undefined }): DependencyEdgeKind {
  if (target.role === "hook") return "uses";
  if (target.role === "store") return "consumes";
  return "calls";
}

// -- Routes --

/** A route declared in code: a `<Route>` element, a route object, or a TanStack file route. */
export interface RouteDeclaration {
  /** Full path, joined with enclosing routes' paths; undefined for pathless (layout and index) routes. */
  path?: string;
  /** Path of the nearest enclosing route that has one. */
  parentPath?: string;
  /** Whether this route sits inside another route declaration. */
  nested: boolean;
  /** Element expressions it renders (`element={<Users />}`). */
  elements: ts.Expression[];
  /** Components it names (`Component={Users}`, `component: Users`). */
  components: string[];
  /** A lazily loaded route module (`lazy: () => import("./users")`). */
  lazyModule?: string;
  /** Nested route declarations and other children, walked after the route. */
  children: ts.Node[];
}

/** `users` under `/app` → `/app/users`; absolute paths stand alone. */
export function joinRoutePath(parent: string | undefined, child: string): string {
  if (child.startsWith("/")) return child;
  if (parent === undefined) return child;
  if (child === "") return parent;
  return `${parent.replace(/\/+$/, "")}/${child}`;
}

function stringValue(expr: ts.Expression | undefined): string | undefined {
  if (!expr) return undefined;
  if (ts.isStringLiteralLike(expr)) return expr.text;
  if (ts.isJsxExpression(expr)) return stringValue(expr.expression);
  return undefined;
}

/**
 * Every route a file declares, keyed by the node that declares it:
 * `<Route>` elements imported from a router, route objects in arrays passed
 * to `createBrowserRouter`/`useRoutes` (directly, or through a variable of
 * the same file) or typed `RouteObject[]`, and TanStack
 * `createFileRoute("/path")({...})` calls.
 */
export function collectRouteDeclarations(
  sourceFile: ts.SourceFile,
  ctx: ReactFileContext,
): Map<ts.Node, RouteDeclaration> {
  const routes = new Map<ts.Node, RouteDeclaration>();
  if (ctx.routerImports.size === 0) return routes;
  const routerName = (expr: ts.Expression): string | undefined =>
    ts.isIdentifier(expr) ? ctx.routerImports.get(expr.text) : undefined;

  const arraysByName = new Map<string, ts.ArrayLiteralExpression>();
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const decl of statement.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer && ts.isArrayLiteralExpression(decl.initializer)) {
        arraysByName.set(decl.name.text, decl.initializer);
      }
    }
  }
  const visitedArrays = new Set<ts.Node>();

  function addRouteArray(array: ts.ArrayLiteralExpression, parentPath: string | undefined, nested: boolean): void {
    if (visitedArrays.has(array)) return;
    visitedArrays.add(array);
    for (const element of array.elements) {
      if (ts.isObjectLiteralExpression(element)) addRouteObject(element, parentPath, nested);
    }
  }

  function addRouteObject(obj: ts.ObjectLiteralExpression, parentPath: string | undefined, nested: boolean): void {
    const property = (name: string): ts.Expression | undefined => {
      for (const prop of obj.properties) {
        if (ts.isPropertyAssignment(prop) && prop.name.getText(sourceFile) === name) return prop.initializer;
        if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === name) return prop.name;
      }
      return undefined;
    };
    const written = stringValue(property("path"));
    const path = written === undefined ? undefined : joinRoutePath(parentPath, written);
    const component = property("Component") ?? property("component");
    const lazy = property("lazy");
    const childArray = property("children");
    const lazyModule = lazy ? findDynamicImport(lazy)?.specifier : undefined;
    const elementExpr = property("element");
    const route: RouteDeclaration = {
      ...(path !== undefined && { path }),
      ...(parentPath !== undefined && { parentPath }),
      nested,
      elements: elementExpr ? [elementExpr] : [],
      components: component && ts.isIdentifier(component) ? [component.text] : [],
      ...(lazyModule && { lazyModule }),
      children: childArray && ts.isArrayLiteralExpression(childArray) ? [...childArray.elements] : [],
    };
    routes.set(obj, route);
    if (childArray && ts.isArrayLiteralExpression(childArray)) addRouteArray(childArray, path ?? parentPath, true);
  }

  function addRouteElement(
    node: ts.JsxElement | ts.JsxSelfClosingElement,
    parentPath: string | undefined,
    nested: boolean,
  ): void {
    const attributes = ts.isJsxElement(node) ? node.openingElement.attributes : node.attributes;
    const attribute = (name: string): ts.JsxAttribute | undefined =>
      attributes.properties.find(
        (attr): attr is ts.JsxAttribute => ts.isJsxAttribute(attr) && attr.name.getText(sourceFile) === name,
      );
    const value = (name: string): ts.Expression | undefined => {
      const init = attribute(name)?.initializer;
      if (!init) return undefined;
      return ts.isJsxExpression(init) ? init.expression : init;
    };
    const written = stringValue(value("path"));
    const path = written === undefined ? undefined : joinRoutePath(parentPath, written);
    const component = value("Component") ?? value("component");
    const lazy = value("lazy");
    const lazyModule = lazy ? findDynamicImport(lazy)?.specifier : undefined;
    const elementExpr = value("element");
    const children = ts.isJsxElement(node) ? [...node.children] : [];
    routes.set(node, {
      ...(path !== undefined && { path }),
      ...(parentPath !== undefined && { parentPath }),
      nested,
      elements: elementExpr ? [elementExpr] : [],
      components: component && ts.isIdentifier(component) ? [component.text] : [],
      ...(lazyModule && { lazyModule }),
      children,
    });
    for (const child of children) walk(child, path ?? parentPath, true);
  }

  function walk(node: ts.Node, parentPath: string | undefined, nested: boolean): void {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName;
      if (ts.isIdentifier(tag) && routerName(tag) === "Route") {
        addRouteElement(node, parentPath, nested);
        return;
      }
    }
    if (ts.isCallExpression(node)) {
      const fn = routerName(node.expression);
      const arg = node.arguments[0];
      if (fn && ROUTE_CONFIG_FUNCTIONS.has(fn) && arg) {
        const array = ts.isArrayLiteralExpression(arg)
          ? arg
          : ts.isIdentifier(arg) ? arraysByName.get(arg.text) : undefined;
        if (array) addRouteArray(array, undefined, false);
      }
      // TanStack Router: `createFileRoute("/posts/$id")({ component: Post })`.
      if (ts.isCallExpression(node.expression) && routerName(node.expression.expression) === "createFileRoute") {
        const path = stringValue(node.expression.arguments[0]);
        const options = node.arguments[0];
        if (path !== undefined && options && ts.isObjectLiteralExpression(options)) {
          const component = options.properties.find(
            (prop): prop is ts.PropertyAssignment =>
              ts.isPropertyAssignment(prop) && prop.name.getText(sourceFile) === "component",
          )?.initializer;
          routes.set(node, {
            path,
            nested: false,
            elements: [],
            components: component && ts.isIdentifier(component) ? [component.text] : [],
            children: [],
          });
          return;
        }
      }
    }
    if (ts.isVariableDeclaration(node) && node.type && node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
      // `const routes: RouteObject[] = [...]`.
      const type = node.type;
      const elementType = ts.isArrayTypeNode(type) ? type.elementType : undefined;
      if (elementType && ts.isTypeReferenceNode(elementType) && ts.isIdentifier(elementType.typeName) &&
        routerName(elementType.typeName) === "RouteObject") {
        addRouteArray(node.initializer, undefined, false);
      }
    }
    ts.forEachChild(node, (child) => walk(child, parentPath, nested));
  }

  walk(sourceFile, undefined, false);
  return routes;
}

/** Signature for a route symbol: the start of its declaration, on one line. */
export function routeSignature(node: ts.Node, sourceFile: ts.SourceFile): string {
  const text = node.getText(sourceFile).replace(/\s+/g, " ");
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

// -- File-based routes (Next.js) --

const NEXT_APP_FILE = /^((?:(?:apps|packages)\/[^/]+\/)?(?:src\/)?)app\/((?:[^/]+\/)*)(page|layout)\.[jt]sx?$/;
const NEXT_PAGES_FILE = /^((?:(?:apps|packages)\/[^/]+\/)?(?:src\/)?)pages\/(.+)\.[jt]sx?$/;

/** A Next.js page or layout file and the route path its directory serves. */
export interface NextRouteFile {
  kind: "page" | "layout";
  /** Route path, e.g. `/users/[id]`; route groups and parallel-route slots are left out. */
  path: string;
  /** Which router: the app/ directory or pages/. Paths only nest within one. */
  router: string;
}

/**
 * The Next.js route a file serves: `app/**\/page.tsx` and `layout.tsx`, and
 * `pages/**` outside `api/` and `_app`/`_document`. Only in projects that
 * depend on `next` (pass `undefined` once that is known, e.g. for route
 * symbols that already exist).
 */
export function nextRouteFile(filePath: string, dependencies: ReadonlySet<string> | undefined): NextRouteFile | undefined {
  if (dependencies && !dependencies.has("next")) return undefined;
  const posix = filePath.replace(/\\/g, "/");
  const app = NEXT_APP_FILE.exec(posix);
  if (app) {
    const segments = (app[2] ?? "").split("/").filter((s) => s && !s.startsWith("(") && !s.startsWith("@"));
    return { kind: app[3] as "page" | "layout", path: `/${segments.join("/")}`, router: `${app[1]}app` };
  }
  const pages = NEXT_PAGES_FILE.exec(posix);
  if (pages) {
    const route = pages[2] ?? "";
    if (route.startsWith("api/") || route === "api" || route.startsWith("_")) return undefined;
    const segments = route.split("/").filter((s) => s !== "index");
    return { kind: "page", path: `/${segments.join("/")}`, router: `${pages[1]}pages` };
  }
  return undefined;
}

/** The longest route path that `path` sits under, among `paths`. */
export function parentRoutePath(path: string, paths: Iterable<string>): string | undefined {
  let best: string | undefined;
  for (const candidate of paths) {
    if (candidate === path) continue;
    const under = candidate === "/" ? path.startsWith("/") : path.startsWith(`${candidate}/`);
    if (under && (best === undefined || candidate.length > best.length)) best = candidate;
  }
  return best;
}

// -- Names for anonymous default exports --

function toPascalCase(text: string): string {
  return text
    .replace(/[[\]().@]/g, "")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join("");
}

const CONVENTIONAL_FILE_NAMES = new Set(["page", "layout", "template", "loading", "error", "not-found", "default"]);

/**
 * A name for a file's anonymous default export (`export default function ()`),
 * from the file's path: `Button/index.tsx` → `Button`, `app/users/page.tsx`
 * → `UsersPage`, `useAuth.ts` → `useAuth`, `format-date.ts` → `FormatDate`.
 * Callers lower-case the first letter for exports that aren't components.
 */
export function defaultExportName(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").split("/");
  const stem = (parts.pop() ?? "").replace(/\.[^.]+$/, "");
  if (isHookName(stem)) return stem;
  const dir = [...parts].reverse().find((part) => !/^\(.*\)$/.test(part) && toPascalCase(part).length > 0);
  let name: string;
  if (stem === "index") {
    name = toPascalCase(dir ?? "index");
  } else if (CONVENTIONAL_FILE_NAMES.has(stem)) {
    const owner = dir && dir !== "app" && dir !== "pages" ? toPascalCase(dir) : "";
    name = owner + toPascalCase(stem);
  } else {
    name = toPascalCase(stem);
  }
  if (name.length === 0) return "Default";
  return /^[0-9]/.test(name) ? `Default${name}` : name;
}

export function lowerFirst(name: string): string {
  return name.length > 0 ? name[0]!.toLowerCase() + name.slice(1) : name;
}
