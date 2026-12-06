import path from "node:path";

import ts from "typescript";

import type {
  DependencyEdge,
  DependencyEdgeKind,
  DependencyResolutionContext,
  IndexedSymbol,
  LanguagePlugin,
  SymbolKind,
  SymbolRole,
} from "../types.js";
import {
  analyzeReactFile,
  callEdgeKind,
  detectClassRole,
  detectFunctionRole,
  detectWrappedReferenceRole,
  isComponentClass,
  isCreateContextCall,
  linkReactNode,
  unwrapComponentWrapper,
  type ReactFileContext,
  type RoleLinker,
  type SymbolRoleInfo,
} from "./react.js";

const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx"];

function getLine(sourceFile: ts.SourceFile, position: number): number {
  const { line } = sourceFile.getLineAndCharacterOfPosition(position);
  return line + 1;
}

function extractSignature(
  node: ts.Node,
  sourceFile: ts.SourceFile,
): string {
  const fullText = node.getText(sourceFile);
  // `sourceFile.text`, not `getText()`: getText() skips the file's leading
  // trivia (e.g. a header comment), which would shift every offset below.
  const sourceText = sourceFile.text;

  const getSigEnd = (): number | null => {
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node)
    ) {
      return node.body?.getStart(sourceFile) ?? null;
    }
    if (ts.isArrowFunction(node) && ts.isBlock(node.body)) {
      return node.body.getStart(sourceFile);
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      // The class body's `{` sits right before its members. Searching the
      // text for the first `{` would stop inside type arguments instead
      // (`extends Component<{ title: string }>`).
      return node.members.pos - 1;
    }
    return null;
  };

  const sigEnd = getSigEnd();
  if (sigEnd !== null) {
    return sourceText.slice(node.getStart(sourceFile), sigEnd).trim();
  }

  return fullText;
}

const MAX_INLINE_EXPRESSION_SIGNATURE = 120;

/**
 * Signature for `const name = <function>` declarations, including functions
 * wrapped in `memo(...)`/`forwardRef(...)` (`wrapperDepth` calls deep). Stops
 * at the function body so multi-line bodies (typically React components)
 * don't end up in the code map, and closes the wrapper calls it cut through.
 * Short single-line expression bodies are kept whole.
 */
function extractVariableFunctionSignature(
  decl: ts.VariableDeclaration,
  fn: ts.ArrowFunction | ts.FunctionExpression,
  wrapperDepth: number,
  sourceFile: ts.SourceFile,
): string {
  const fullText = decl.getText(sourceFile);
  if (
    !ts.isBlock(fn.body) &&
    !fullText.includes("\n") &&
    fullText.length <= MAX_INLINE_EXPRESSION_SIGNATURE
  ) {
    return fullText;
  }
  const head = sourceFile.text
    .slice(decl.getStart(sourceFile), fn.body.getStart(sourceFile))
    .trim();
  const elided = ts.isBlock(fn.body) && wrapperDepth === 0 ? "" : " …";
  return `${head}${elided}${")".repeat(wrapperDepth)}`;
}

function firstLine(node: ts.Node, sourceFile: ts.SourceFile): string {
  return node.getText(sourceFile).split("\n")[0] ?? "";
}

function isExported(node: ts.Declaration): boolean {
  return hasModifier(node, ts.SyntaxKind.ExportKeyword);
}

function extractJSDoc(node: ts.Node, sourceFile: ts.SourceFile): string | undefined {
  const nodeWithJSDoc = node as ts.Node & { jsDoc?: ts.NodeArray<ts.JSDoc> };
  const jsDoc = nodeWithJSDoc.jsDoc?.[0];
  if (!jsDoc) return undefined;
  const fullText = jsDoc.getText(sourceFile);
  const cleaned = fullText
    .replace(/^\s*\/\*\*/, "")
    .replace(/\*\/\s*$/, "")
    .replace(/^\s*\*\s?/gm, "")
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

type FunctionLike = ts.ArrowFunction | ts.FunctionExpression;

function isFunctionExpressionLike(node: ts.Expression): node is FunctionLike {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

/**
 * The variable initializers this plugin turns into symbols. Both passes
 * classify through here, so the edge pass only attributes edges to
 * variables the index pass actually recorded (a `const Status = makeEnum()`
 * beside `type Status` must not borrow the type's edges).
 */
type VariableInitializer =
  | { type: "class"; node: ts.ClassExpression }
  /** A function, possibly wrapped: `memo(forwardRef(() => ...))` has depth 2. */
  | { type: "function"; fn: FunctionLike; wrapperDepth: number }
  /** `memo(Impl)` and other wrappers around a non-function. */
  | { type: "wrapped" }
  | { type: "context" };

function classifyVariableInitializer(init: ts.Expression): VariableInitializer | undefined {
  if (ts.isClassExpression(init)) return { type: "class", node: init };
  const { inner, depth } = unwrapComponentWrapper(init);
  if (isFunctionExpressionLike(inner)) return { type: "function", fn: inner, wrapperDepth: depth };
  if (depth > 0) return { type: "wrapped" };
  if (isCreateContextCall(init)) return { type: "context" };
  return undefined;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === kind) ?? false);
}

// -- Module resolution (which file an import names) --

/** `foo`, `foo.tsx`, `foo/index.ts`, ...: what a module specifier may name. */
const MODULE_SUFFIXES = ["", ...EXTENSIONS, ...EXTENSIONS.map((ext) => `/index${ext}`)];

/**
 * Where an import specifier points: a project file, something outside the
 * project (a package, an asset, a file no plugin indexes), or unknown (a
 * path alias that matched no single file).
 */
type ModuleTarget = { file: string } | "external" | "unknown";

function toPosix(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

/**
 * Resolve import specifiers against the project's files. Keys are matched
 * in POSIX form and returned as given, so Windows paths resolve too.
 */
function createModuleResolver(
  projectFiles: Iterable<string>,
  workspacePackages: ReadonlySet<string>,
): (fromFile: string, specifier: string) => ModuleTarget {
  const byPosix = new Map<string, string>();
  const topDirs = new Set<string>();
  for (const key of projectFiles) {
    const posix = toPosix(key);
    byPosix.set(posix, key);
    const slash = posix.indexOf("/");
    if (slash > 0) topDirs.add(posix.slice(0, slash));
  }

  function findFile(base: string): string | undefined {
    // NodeNext-style imports name the emitted file: "./foo.js" for foo.ts.
    for (const stem of new Set([base, base.replace(/\.[cm]?jsx?$/, "")])) {
      for (const suffix of MODULE_SUFFIXES) {
        const key = byPosix.get(stem + suffix);
        if (key) return key;
      }
    }
    return undefined;
  }

  /** The one file whose module path ends with `rest` (`components/Button`). */
  const suffixMatches = new Map<string, string | undefined>();
  function findBySuffix(rest: string): string | undefined {
    if (suffixMatches.has(rest)) return suffixMatches.get(rest);
    let match: string | undefined;
    for (const [posix, key] of byPosix) {
      const stem = posix.replace(/\.[cm]?[jt]sx?$/, "").replace(/\/index$/, "");
      if (stem !== rest && !stem.endsWith(`/${rest}`)) continue;
      if (match !== undefined) {
        match = undefined;
        break;
      }
      match = key;
    }
    suffixMatches.set(rest, match);
    return match;
  }

  return (fromFile, specifier) => {
    if (specifier.startsWith(".")) {
      const file = findFile(path.posix.join(path.posix.dirname(toPosix(fromFile)), specifier));
      return file ? { file } : "external";
    }
    // Path aliases (`@/x`, `~/x`, `#x`) and baseUrl imports (`src/x`) name
    // project files, but we don't read tsconfig: match by path suffix.
    const firstSegment = specifier.split("/")[0] ?? "";
    if (/^(@\/|[~#])/.test(specifier) || topDirs.has(firstSegment)) {
      const rest = specifier.replace(/^(@\/|[~#]\/?)/, "");
      const file = findFile(rest) ?? findBySuffix(rest);
      return file ? { file } : "unknown";
    }
    // A sibling package in a monorepo: its files are project files, but we
    // don't map its entry point, so its names fall back to lookup by name.
    const packageName = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
    if (workspacePackages.has(packageName)) return "unknown";
    // `@scope/pkg` is a package unless it names a project path (`@components/Button`).
    if (specifier.includes("/")) {
      const file = findBySuffix(specifier.replace(/^@/, ""));
      if (file) return { file };
    }
    return "external";
  };
}

/**
 * What a name imported into a file refers to. `importedName` is the
 * export's name: "default", "*" for a namespace, or a named export.
 */
type ImportBinding =
  | { kind: "project"; file: string; importedName: string }
  /** A package or asset: never a project symbol. */
  | { kind: "external" }
  /** A path alias or sibling package we couldn't place: look the name up project-wide. */
  | { kind: "unknown"; importedName: string };

/** Local name → what it imports, for every import a file makes. */
function collectImportBindings(
  sourceFile: ts.SourceFile,
  filePath: string,
  resolveModule: (fromFile: string, specifier: string) => ModuleTarget,
): Map<string, ImportBinding> {
  const bindings = new Map<string, ImportBinding>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const clause = statement.importClause;
    if (!clause) continue;
    const target = resolveModule(filePath, statement.moduleSpecifier.text);
    const bind = (local: string, importedName: string): void => {
      bindings.set(
        local,
        typeof target === "object"
          ? { kind: "project", file: target.file, importedName }
          : target === "external" ? { kind: "external" } : { kind: "unknown", importedName },
      );
    };
    if (clause.name) bind(clause.name.text, "default");
    const named = clause.namedBindings;
    if (named && ts.isNamespaceImport(named)) bind(named.name.text, "*");
    if (named && ts.isNamedImports(named)) {
      for (const element of named.elements) {
        bind(element.name.text, (element.propertyName ?? element.name).text);
      }
    }
  }
  return bindings;
}

function createPlugin() {
  const astCache = new Map<string, ts.SourceFile>();

  return {
    name: "typescript",
    extensions: EXTENSIONS,

    canIndex(filePath: string): boolean {
      const lower = filePath.toLowerCase();
      return EXTENSIONS.some((ext) => lower.endsWith(ext));
    },

    indexFile(filePath: string, content: string): IndexedSymbol[] {
      const sourceFile = ts.createSourceFile(
        filePath,
        content,
        ts.ScriptTarget.Latest,
        true,
      );
      astCache.set(filePath, sourceFile);
      const react = analyzeReactFile(sourceFile);

      const symbols: IndexedSymbol[] = [];
      let currentClass: string | null = null;

      /** Record a symbol spanning `node`; branches only state what differs. */
      function addSymbol(
        node: ts.Node,
        fields: {
          name: string;
          qualifiedName?: string;
          kind: SymbolKind;
          signature: string;
          exported: boolean;
          docNode?: ts.Node;
          role?: SymbolRoleInfo | undefined;
        },
      ): void {
        const doc = extractJSDoc(fields.docNode ?? node, sourceFile);
        symbols.push({
          name: fields.name,
          qualifiedName: fields.qualifiedName ?? fields.name,
          kind: fields.kind,
          filePath,
          startLine: getLine(sourceFile, node.getStart(sourceFile)),
          endLine: getLine(sourceFile, node.getEnd()),
          signature: fields.signature,
          exported: fields.exported,
          dependencies: [],
          ...(doc && { docComment: doc }),
          ...fields.role,
        });
      }

      function visitClass(
        node: ts.ClassLikeDeclaration,
        span: ts.Node,
        name: string,
        exported: boolean,
        docNode?: ts.Node,
      ): void {
        addSymbol(span, {
          name,
          kind: "class",
          signature: extractSignature(node, sourceFile),
          exported,
          ...(docNode && { docNode }),
          role: detectClassRole(node, react),
        });
        const prevClass = currentClass;
        currentClass = name;
        ts.forEachChild(node, visit);
        currentClass = prevClass;
      }

      function visitVariableStatement(node: ts.VariableStatement): void {
        const exported =
          node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
        for (const decl of node.declarationList.declarations) {
          const init = decl.initializer;
          if (!ts.isIdentifier(decl.name) || !init) continue;
          const name = decl.name.text;
          const shape = classifyVariableInitializer(init);
          if (!shape) continue;
          if (shape.type === "class") {
            visitClass(shape.node, decl, name, exported, node);
            continue;
          }

          const common = { name, exported, docNode: node };
          if (shape.type === "function") {
            addSymbol(decl, {
              ...common,
              kind: "function",
              signature: extractVariableFunctionSignature(decl, shape.fn, shape.wrapperDepth, sourceFile),
              role: detectFunctionRole(name, shape.fn, shape.wrapperDepth > 0, react),
            });
            continue;
          }
          addSymbol(decl, {
            ...common,
            kind: "variable",
            signature: firstLine(decl, sourceFile),
            role: shape.type === "context" ? { role: "context" } : detectWrappedReferenceRole(name),
          });
        }
      }

      function visit(node: ts.Node): void {
        if (ts.isFunctionDeclaration(node) && node.name) {
          const name = node.name.getText(sourceFile);
          addSymbol(node, {
            name,
            qualifiedName: currentClass ? `${currentClass}.${name}` : name,
            kind: "function",
            signature: extractSignature(node, sourceFile),
            exported: isExported(node),
            role: currentClass ? undefined : detectFunctionRole(name, node, false, react),
          });
          return;
        }

        if (
          (ts.isClassDeclaration(node) || ts.isClassExpression(node)) &&
          node.name
        ) {
          visitClass(
            node,
            node,
            node.name.getText(sourceFile),
            ts.isClassDeclaration(node) ? isExported(node) : false,
          );
          return;
        }

        if (ts.isConstructorDeclaration(node)) {
          addSymbol(node, {
            name: "constructor",
            qualifiedName: currentClass ? `${currentClass}.constructor` : "constructor",
            kind: "method",
            signature: extractSignature(node, sourceFile),
            exported: false,
          });
          return;
        }

        if (ts.isMethodDeclaration(node) && node.name) {
          const name =
            ts.isComputedPropertyName(node.name)
              ? "[computed]"
              : node.name.getText(sourceFile);
          addSymbol(node, {
            name,
            qualifiedName: currentClass ? `${currentClass}.${name}` : name,
            kind: "method",
            signature: extractSignature(node, sourceFile),
            exported: false,
          });
          return;
        }

        if (ts.isInterfaceDeclaration(node) && node.name) {
          const name = node.name.getText(sourceFile);
          addSymbol(node, {
            name,
            kind: "interface",
            signature: firstLine(node, sourceFile) || `interface ${name}`,
            exported: isExported(node),
          });
          return;
        }

        if (ts.isTypeAliasDeclaration(node) && node.name) {
          const name = node.name.getText(sourceFile);
          addSymbol(node, {
            name,
            kind: "type",
            signature: firstLine(node, sourceFile) || `type ${name}`,
            exported: isExported(node),
          });
          return;
        }

        if (ts.isVariableStatement(node)) {
          visitVariableStatement(node);
          return;
        }

        ts.forEachChild(node, visit);
      }

      visit(sourceFile);
      return symbols;
    },

    resolveDependencies(
      symbols: IndexedSymbol[],
      projectFiles: Map<string, string>,
      context?: DependencyResolutionContext,
    ): DependencyEdge[] {
      const symbolSet = new Set(symbols.map((s) => s.qualifiedName));
      const symbolsByLookup = new Map<string, IndexedSymbol[]>();
      const edges: DependencyEdge[] = [];
      const edgeKeys = new Set<string>();
      const rootDir = "/project";

      function addLookup(key: string, symbol: IndexedSymbol): void {
        if (key.length === 0) return;
        const existing = symbolsByLookup.get(key);
        if (existing) {
          existing.push(symbol);
        } else {
          symbolsByLookup.set(key, [symbol]);
        }
      }

      for (const symbol of symbols) {
        const lookupKeys = new Set([
          symbol.qualifiedName,
          symbol.name,
          symbol.originalQualifiedName ?? "",
          symbol.displayName ?? "",
          ...(symbol.aliases ?? []),
        ]);
        for (const key of lookupKeys) {
          addLookup(key, symbol);
        }
      }

      function addEdge(
        from: string,
        to: string,
        kind: DependencyEdgeKind,
      ): void {
        const edgeKey = `${from}->${to}:${kind}`;
        if (symbolSet.has(from) && symbolSet.has(to) && !edgeKeys.has(edgeKey)) {
          edgeKeys.add(edgeKey);
          edges.push({ from, to, kind });
        }
      }

      function resolveCandidates(rawName: string, filePath?: string): IndexedSymbol[] {
        const matches = symbolsByLookup.get(rawName) ?? [];
        return filePath === undefined
          ? matches
          : matches.filter((symbol) => symbol.filePath === filePath);
      }

      // -- Following imports to the symbol they name --

      const resolveModule = createModuleResolver(projectFiles.keys(), context?.workspacePackages ?? new Set());
      const sourceFiles = new Map<string, ts.SourceFile>();
      const bindingsByFile = new Map<string, Map<string, ImportBinding>>();

      function getSourceFile(filePath: string): ts.SourceFile {
        let sourceFile = sourceFiles.get(filePath) ?? astCache.get(filePath);
        sourceFile ??= ts.createSourceFile(
          path.join(rootDir, filePath),
          projectFiles.get(filePath) ?? "",
          ts.ScriptTarget.Latest,
          true,
        );
        sourceFiles.set(filePath, sourceFile);
        return sourceFile;
      }

      function getBindings(filePath: string): Map<string, ImportBinding> {
        let bindings = bindingsByFile.get(filePath);
        if (!bindings) {
          bindings = collectImportBindings(getSourceFile(filePath), filePath, resolveModule);
          bindingsByFile.set(filePath, bindings);
        }
        return bindings;
      }

      /** A symbol name, in one file or (file undefined) anywhere in the project. */
      interface ExportTarget { file: string | undefined; name: string }

      /** What an import binding of `local` names. */
      function resolveBinding(binding: ImportBinding, local: string, seen = new Set<string>()): ExportTarget | undefined {
        switch (binding.kind) {
          case "external":
            return undefined;
          case "unknown":
            // A default or namespace import has no export name to go by.
            return {
              file: undefined,
              name: binding.importedName === "default" || binding.importedName === "*" ? local : binding.importedName,
            };
          case "project":
            return resolveExport(binding.file, binding.importedName, seen);
        }
      }

      /** The symbol `local` names in `filePath`: declared there, or imported. */
      function resolveLocal(filePath: string, local: string, seen: Set<string>): ExportTarget | undefined {
        if (resolveCandidates(local, filePath).length > 0) return { file: filePath, name: local };
        const binding = getBindings(filePath).get(local);
        return binding && resolveBinding(binding, local, seen);
      }

      /**
       * The symbol `filePath` exports as `exported` ("default" for its
       * default export), following re-exports through barrel files.
       */
      function resolveExport(
        filePath: string,
        exported: string,
        seen = new Set<string>(),
      ): ExportTarget | undefined {
        const key = `${filePath}\0${exported}`;
        if (seen.has(key)) return undefined;
        seen.add(key);
        // `export * from` a module we couldn't place: tried last, by name.
        let unknownStar = false;

        for (const statement of getSourceFile(filePath).statements) {
          if (exported === "default") {
            if (
              (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
              statement.name &&
              hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
            ) {
              return { file: filePath, name: statement.name.text };
            }
            if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
              // `export default Card`, or `export default memo(Card)`.
              const { inner } = unwrapComponentWrapper(statement.expression);
              return ts.isIdentifier(inner) ? resolveLocal(filePath, inner.text, seen) : undefined;
            }
          }
          if (!ts.isExportDeclaration(statement)) continue;
          const target = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
            ? resolveModule(filePath, statement.moduleSpecifier.text)
            : undefined;
          const clause = statement.exportClause;

          if (clause && ts.isNamedExports(clause)) {
            // `export { a as b }` and `export { a as b } from "./m"`.
            const element = clause.elements.find((e) => e.name.text === exported);
            if (!element) continue;
            const local = (element.propertyName ?? element.name).text;
            if (target === undefined) return resolveLocal(filePath, local, seen);
            if (target === "external") return undefined;
            return target === "unknown" ? { file: undefined, name: local } : resolveExport(target.file, local, seen);
          }
          if (!clause && target !== undefined && exported !== "default") {
            // `export * from "./m"`.
            if (target === "unknown") unknownStar = true;
            const found = typeof target === "object" ? resolveExport(target.file, exported, seen) : undefined;
            if (found) return found;
          }
        }
        if (exported === "default" || exported === "*") return undefined;
        if (resolveCandidates(exported, filePath).length > 0) return { file: filePath, name: exported };
        return unknownStar ? { file: undefined, name: exported } : undefined;
      }

      // -- Resolving a reference to its targets --

      interface FileScope {
        filePath: string;
        bindings: Map<string, ImportBinding>;
        react: ReactFileContext;
        /** React edges (see linkReactNode), resolved through this file's imports. */
        link: RoleLinker;
      }

      type TargetFilter = (symbol: IndexedSymbol) => boolean;
      const ofKinds = (...kinds: SymbolKind[]): TargetFilter =>
        (symbol) => kinds.includes(symbol.kind);
      const withRole = (role: SymbolRole): TargetFilter =>
        (symbol) => symbol.role === role;

      /**
       * Targets for a reference to `rawTo` in a file. A name the file imports
       * resolves to exactly the symbol that import names, or to nothing when
       * it comes from a package or asset. A name the file doesn't import is
       * looked up in the file itself, then project-wide (globals, ambient
       * types, path aliases we couldn't place).
       */
      function resolveTargets(rawTo: string, scope: FileScope, accept: TargetFilter): IndexedSymbol[] {
        const dot = rawTo.indexOf(".");
        const binding = scope.bindings.get(dot < 0 ? rawTo : rawTo.slice(0, dot));
        if (binding?.kind === "external") return [];
        let target: ExportTarget | undefined;
        if (binding && dot < 0) {
          target = resolveBinding(binding, rawTo);
        } else if (binding?.kind === "project" && binding.importedName === "*") {
          // `NS.Name` through `import * as NS from "./m"`.
          target = resolveExport(binding.file, rawTo.slice(dot + 1));
        } else {
          const sameFile = resolveCandidates(rawTo, scope.filePath).filter(accept);
          return sameFile.length > 0 ? sameFile : resolveCandidates(rawTo).filter(accept);
        }
        return target ? resolveCandidates(target.name, target.file).filter(accept) : [];
      }

      /** Add `rawFrom → target` edges; returns whether `rawTo` resolved to any target. */
      function addResolvedEdges(
        rawFrom: string,
        rawTo: string,
        kind: DependencyEdgeKind | ((target: IndexedSymbol) => DependencyEdgeKind),
        scope: FileScope,
        accept: TargetFilter,
      ): boolean {
        const toMatches = resolveTargets(rawTo, scope, accept);
        for (const fromSymbol of resolveCandidates(rawFrom, scope.filePath)) {
          for (const toSymbol of toMatches) {
            addEdge(fromSymbol.qualifiedName, toSymbol.qualifiedName, typeof kind === "string" ? kind : kind(toSymbol));
          }
        }
        return toMatches.length > 0;
      }

      const typeTargets = ofKinds("type", "interface", "class");
      const callTargets = ofKinds("function", "class", "variable");

      function collectTypeRefs(node: ts.Node, from: string, scope: FileScope): void {
        if (ts.isTypeReferenceNode(node)) {
          const name = node.typeName.getText();
          addResolvedEdges(from, name, "references", scope, typeTargets);
          if (ts.isQualifiedName(node.typeName)) {
            const left = node.typeName.left;
            if (ts.isIdentifier(left)) {
              addResolvedEdges(from, left.getText(), "references", scope, typeTargets);
            }
          }
        }
        ts.forEachChild(node, (n) => collectTypeRefs(n, from, scope));
      }

      /**
       * Collect call edges (`uses` when the callee is a hook) plus React
       * element and context edges from `node`. `renderFrom` receives element
       * edges: the class itself inside class components, otherwise `from`.
       */
      function collectCalls(
        node: ts.Node,
        from: string,
        scope: FileScope,
        renderFrom: string = from,
      ): void {
        linkReactNode(node, from, renderFrom, scope.link);
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
          addResolvedEdges(from, node.expression.text, callEdgeKind, scope, callTargets);
        }
        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
          addResolvedEdges(from, node.expression.text, "calls", scope, ofKinds("class", "function"));
        }
        ts.forEachChild(node, (n) => collectCalls(n, from, scope, renderFrom));
      }

      for (const filePath of projectFiles.keys()) {
        const sourceFile = getSourceFile(filePath);
        const scope: FileScope = {
          filePath,
          bindings: getBindings(filePath),
          react: analyzeReactFile(sourceFile),
          link: (from, to, kind, role) => addResolvedEdges(from, to, kind, scope, withRole(role)),
        };

        let currentClass: string | null = null;
        // Set while inside a class component, so elements created by its
        // methods and property initializers belong to the class itself.
        let currentRenderOwner: string | null = null;

        function visitClassNode(
          node: ts.ClassDeclaration | ts.ClassExpression,
          name: string,
        ): void {
          const prevClass = currentClass;
          const prevRenderOwner = currentRenderOwner;
          currentClass = name;
          currentRenderOwner = isComponentClass(node, scope.react) ? name : null;

          if (symbolSet.has(name)) {
            for (const clause of node.heritageClauses ?? []) {
              for (const type of clause.types) {
                const expr = type.expression;
                const target =
                  ts.isIdentifier(expr)
                    ? expr.getText()
                    : ts.isPropertyAccessExpression(expr)
                      ? expr.expression.getText()
                      : expr.getText();
                const kind: DependencyEdgeKind =
                  clause.token === ts.SyntaxKind.ExtendsKeyword
                    ? "extends"
                    : "implements";
                addResolvedEdges(name, target, kind, scope, ofKinds("class", "interface"));
              }
            }
          }

          ts.forEachChild(node, visit);
          currentClass = prevClass;
          currentRenderOwner = prevRenderOwner;
        }

        function visit(node: ts.Node): void {
          if (
            (ts.isClassDeclaration(node) || ts.isClassExpression(node)) &&
            node.name
          ) {
            const name = node.name.getText(sourceFile);
            visitClassNode(node, name);
            return;
          }

          if (ts.isConstructorDeclaration(node)) {
            const from = currentClass ? `${currentClass}.constructor` : "constructor";
            if (resolveCandidates(from, filePath).length > 0) {
              collectTypeRefs(node, from, scope);
              collectCalls(node, from, scope, currentRenderOwner ?? from);
            }
            return;
          }

          if (ts.isMethodDeclaration(node) && node.name) {
            const name =
              ts.isComputedPropertyName(node.name)
                ? "[computed]"
                : node.name.getText(sourceFile);
            const from = currentClass ? `${currentClass}.${name}` : name;
            if (resolveCandidates(from, filePath).length > 0) {
              collectTypeRefs(node, from, scope);
              collectCalls(node, from, scope, currentRenderOwner ?? from);
            }
            return;
          }

          // Class component fields like `renderHeader = () => <Header />`
          // are not symbols; attribute what they do to the component.
          if (ts.isPropertyDeclaration(node) && node.initializer && currentRenderOwner) {
            collectCalls(node.initializer, currentRenderOwner, scope);
            return;
          }

          if (ts.isFunctionDeclaration(node) && node.name) {
            const name = node.name.getText(sourceFile);
            const from = currentClass ? `${currentClass}.${name}` : name;
            if (resolveCandidates(from, filePath).length > 0) {
              collectTypeRefs(node, from, scope);
              collectCalls(node, from, scope);
            }
            return;
          }

          if (ts.isVariableStatement(node)) {
            for (const decl of node.declarationList.declarations) {
              const init = decl.initializer;
              if (!ts.isIdentifier(decl.name) || !init) continue;
              const name = decl.name.text;
              const shape = classifyVariableInitializer(init);
              if (!shape) continue;
              if (shape.type === "class") {
                visitClassNode(shape.node, name);
                continue;
              }
              if (resolveCandidates(name, filePath).length === 0) continue;
              collectTypeRefs(decl, name, scope);
              collectCalls(decl, name, scope);
            }
            return;
          }

          ts.forEachChild(node, visit);
        }

        visit(sourceFile);
      }

      astCache.clear();
      return edges;
    },
  };
}

export const typescriptPlugin = createPlugin() satisfies LanguagePlugin;
