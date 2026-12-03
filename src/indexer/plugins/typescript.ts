import path from "node:path";

import ts from "typescript";

import type {
  DependencyEdge,
  DependencyEdgeKind,
  IndexedSymbol,
  LanguagePlugin,
  ReactSymbolRole,
} from "../types.js";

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
      const text = sourceText.slice(node.getStart(), node.getEnd());
      const braceIdx = text.indexOf("{");
      return braceIdx >= 0 ? node.getStart() + braceIdx : null;
    }
    return null;
  };

  const sigEnd = getSigEnd();
  if (sigEnd !== null) {
    const sig = sourceText.slice(node.getStart(), sigEnd).trim();
    return sig.endsWith(")") ? sig : sig;
  }

  return fullText;
}

const MAX_INLINE_EXPRESSION_SIGNATURE = 120;

/**
 * Signature for `const name = <function>` declarations, including functions
 * wrapped in calls such as `memo(...)` or `forwardRef(...)`. Stops at the
 * function body so multi-line bodies (typically React components) don't end
 * up in the code map. Short single-line expression bodies are kept whole.
 */
function extractVariableFunctionSignature(
  decl: ts.VariableDeclaration,
  fn: ts.ArrowFunction | ts.FunctionExpression,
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
  return ts.isBlock(fn.body) ? head : `${head} …`;
}

// -- React detection (syntax-only) --

const COMPONENT_WRAPPERS = new Set(["memo", "forwardRef"]);
const COMPONENT_BASE_CLASSES = new Set(["Component", "PureComponent"]);
const CONTEXT_READERS = new Set(["useContext", "use"]);

/** React's hook naming rule: `use` followed by an uppercase letter or digit. */
export function isHookName(name: string): boolean {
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

/**
 * Unwrap `memo(...)`, `forwardRef(...)` and nested combinations
 * (`memo(forwardRef(...))`, `React.memo(...)`) down to the inner function.
 */
function unwrapComponentWrapper(
  expr: ts.Expression,
): ts.ArrowFunction | ts.FunctionExpression | undefined {
  let current: ts.Expression = expr;
  let wrapped = false;
  while (ts.isCallExpression(current)) {
    const callee = getCalleeName(current.expression);
    const firstArg = current.arguments[0];
    if (!callee || !COMPONENT_WRAPPERS.has(callee) || !firstArg) return undefined;
    wrapped = true;
    current = firstArg;
  }
  if (!wrapped) return undefined;
  return ts.isArrowFunction(current) || ts.isFunctionExpression(current)
    ? current
    : undefined;
}

function isCreateContextCall(expr: ts.Expression): boolean {
  return ts.isCallExpression(expr) && getCalleeName(expr.expression) === "createContext";
}

function containsJsx(node: ts.Node): boolean {
  if (
    ts.isJsxElement(node) ||
    ts.isJsxSelfClosingElement(node) ||
    ts.isJsxFragment(node)
  ) {
    return true;
  }
  return ts.forEachChild(node, containsJsx) ?? false;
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

function isComponentClass(node: ts.ClassLikeDeclaration): boolean {
  for (const clause of node.heritageClauses ?? []) {
    if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
    for (const type of clause.types) {
      const expr = type.expression;
      const base = ts.isIdentifier(expr)
        ? expr.text
        : ts.isPropertyAccessExpression(expr)
          ? expr.name.text
          : undefined;
      if (base && COMPONENT_BASE_CLASSES.has(base)) return true;
    }
  }
  return false;
}

/**
 * React metadata for a function-like symbol: a hook if it follows the hook
 * naming rule, a component if it is capitalized and either renders JSX or
 * is wrapped in `memo`/`forwardRef`.
 */
function detectFunctionReactInfo(
  name: string,
  fn: ts.Node,
  wrapped: boolean,
): IndexedSymbol["react"] {
  if (isHookName(name)) {
    const hooks = collectHookCalls(fn);
    return hooks.length > 0 ? { role: "hook", hooks } : { role: "hook" };
  }
  if (isComponentName(name) && (wrapped || containsJsx(fn))) {
    const hooks = collectHookCalls(fn);
    return hooks.length > 0 ? { role: "component", hooks } : { role: "component" };
  }
  return undefined;
}

function isExported(node: ts.Declaration): boolean {
  if (ts.canHaveModifiers(node)) {
    const mods = ts.getModifiers(node);
    if (mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      return true;
    }
  }
  return false;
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

      const symbols: IndexedSymbol[] = [];
      let currentClass: string | null = null;

      function visit(node: ts.Node): void {
        if (ts.isFunctionDeclaration(node) && node.name) {
          const name = node.name.getText(sourceFile);
          const qualifiedName = currentClass ? `${currentClass}.${name}` : name;
          const doc = extractJSDoc(node, sourceFile);
          const react = currentClass ? undefined : detectFunctionReactInfo(name, node, false);
          symbols.push({
            name,
            qualifiedName,
            kind: "function",
            filePath,
            startLine: getLine(sourceFile, node.getStart(sourceFile)),
            endLine: getLine(sourceFile, node.getEnd()),
            signature: extractSignature(node, sourceFile),
            exported: isExported(node),
            dependencies: [],
            ...(doc && { docComment: doc }),
            ...(react && { react }),
          });
          return;
        }

        if (
          (ts.isClassDeclaration(node) || ts.isClassExpression(node)) &&
          node.name
        ) {
          const name = node.name.getText(sourceFile);
          const prevClass = currentClass;
          currentClass = name;
          const doc = extractJSDoc(node, sourceFile);
          const isComponent = isComponentClass(node);
          symbols.push({
            name,
            qualifiedName: name,
            kind: "class",
            filePath,
            startLine: getLine(sourceFile, node.getStart(sourceFile)),
            endLine: getLine(sourceFile, node.getEnd()),
            signature: extractSignature(node, sourceFile),
            exported: ts.isClassDeclaration(node) ? isExported(node) : false,
            dependencies: [],
            ...(doc && { docComment: doc }),
            ...(isComponent && { react: { role: "component" as const } }),
          });
          ts.forEachChild(node, visit);
          currentClass = prevClass;
          return;
        }

        if (ts.isConstructorDeclaration(node)) {
          const qualifiedName = currentClass
            ? `${currentClass}.constructor`
            : "constructor";
          const doc = extractJSDoc(node, sourceFile);
          symbols.push({
            name: "constructor",
            qualifiedName,
            kind: "method",
            filePath,
            startLine: getLine(sourceFile, node.getStart(sourceFile)),
            endLine: getLine(sourceFile, node.getEnd()),
            signature: extractSignature(node, sourceFile),
            exported: false,
            dependencies: [],
            ...(doc && { docComment: doc }),
          });
          return;
        }

        if (ts.isMethodDeclaration(node) && node.name) {
          const name =
            ts.isComputedPropertyName(node.name)
              ? "[computed]"
              : node.name.getText(sourceFile);
          const qualifiedName = currentClass ? `${currentClass}.${name}` : name;
          const doc = extractJSDoc(node, sourceFile);
          symbols.push({
            name,
            qualifiedName,
            kind: "method",
            filePath,
            startLine: getLine(sourceFile, node.getStart(sourceFile)),
            endLine: getLine(sourceFile, node.getEnd()),
            signature: extractSignature(node, sourceFile),
            exported: false,
            dependencies: [],
            ...(doc && { docComment: doc }),
          });
          return;
        }

        if (ts.isInterfaceDeclaration(node) && node.name) {
          const name = node.name.getText(sourceFile);
          const doc = extractJSDoc(node, sourceFile);
          symbols.push({
            name,
            qualifiedName: name,
            kind: "interface",
            filePath,
            startLine: getLine(sourceFile, node.getStart(sourceFile)),
            endLine: getLine(sourceFile, node.getEnd()),
            signature: node.getText(sourceFile).split("\n")[0] ?? `interface ${name}`,
            exported: isExported(node),
            dependencies: [],
            ...(doc && { docComment: doc }),
          });
          return;
        }

        if (ts.isTypeAliasDeclaration(node) && node.name) {
          const name = node.name.getText(sourceFile);
          const doc = extractJSDoc(node, sourceFile);
          symbols.push({
            name,
            qualifiedName: name,
            kind: "type",
            filePath,
            startLine: getLine(sourceFile, node.getStart(sourceFile)),
            endLine: getLine(sourceFile, node.getEnd()),
            signature: node.getText(sourceFile).split("\n")[0] ?? `type ${name}`,
            exported: isExported(node),
            dependencies: [],
            ...(doc && { docComment: doc }),
          });
          return;
        }

        if (ts.isVariableStatement(node)) {
          const exported =
            node.modifiers?.some(
              (m) => m.kind === ts.SyntaxKind.ExportKeyword,
            ) ?? false;
          const doc = extractJSDoc(node, sourceFile);
          for (const decl of node.declarationList.declarations) {
            const init = decl.initializer;
            if (!ts.isIdentifier(decl.name) || !init) continue;

            const wrappedFn = unwrapComponentWrapper(init);
            const fn = ts.isArrowFunction(init) || ts.isFunctionExpression(init)
              ? init
              : wrappedFn;

            if (fn) {
              const name = decl.name.getText(sourceFile);
              // Calls that wrap something other than memo/forwardRef (e.g.
              // `styled.div(...)`, `debounce(fn)`) never reach here: `fn` is
              // only set for bare functions or recognized component wrappers.
              const react = detectFunctionReactInfo(name, fn, fn === wrappedFn);
              symbols.push({
                name,
                qualifiedName: name,
                kind: "function",
                filePath,
                startLine: getLine(sourceFile, decl.getStart(sourceFile)),
                endLine: getLine(sourceFile, decl.getEnd()),
                signature: extractVariableFunctionSignature(decl, fn, sourceFile),
                exported,
                dependencies: [],
                ...(doc && { docComment: doc }),
                ...(react && { react }),
              });
            } else if (ts.isClassExpression(init)) {
              const name = decl.name.getText(sourceFile);
              const prevClass = currentClass;
              currentClass = name;
              const isComponent = isComponentClass(init);
              symbols.push({
                name,
                qualifiedName: name,
                kind: "class",
                filePath,
                startLine: getLine(sourceFile, decl.getStart(sourceFile)),
                endLine: getLine(sourceFile, decl.getEnd()),
                signature: extractSignature(init, sourceFile),
                exported,
                dependencies: [],
                ...(doc && { docComment: doc }),
                ...(isComponent && { react: { role: "component" as const } }),
              });
              ts.forEachChild(init, visit);
              currentClass = prevClass;
            } else if (isCreateContextCall(init)) {
              const name = decl.name.getText(sourceFile);
              symbols.push({
                name,
                qualifiedName: name,
                kind: "variable",
                filePath,
                startLine: getLine(sourceFile, decl.getStart(sourceFile)),
                endLine: getLine(sourceFile, decl.getEnd()),
                signature: decl.getText(sourceFile).split("\n")[0] ?? name,
                exported,
                dependencies: [],
                ...(doc && { docComment: doc }),
                react: { role: "context" },
              });
            }
          }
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

      function resolveCandidates(
        rawName: string,
        filePath?: string,
        kinds?: IndexedSymbol["kind"][],
      ): IndexedSymbol[] {
        const matches = symbolsByLookup.get(rawName) ?? [];
        return matches.filter((symbol) =>
          (filePath === undefined || symbol.filePath === filePath) &&
          (kinds === undefined || kinds.includes(symbol.kind)),
        );
      }

      function addResolvedEdges(
        rawFrom: string,
        rawTo: string,
        kind: DependencyEdgeKind,
        filePath: string,
        targetKinds?: IndexedSymbol["kind"][],
      ): void {
        const fromMatches = resolveCandidates(rawFrom, filePath);
        const sameFileTargets = resolveCandidates(rawTo, filePath, targetKinds);
        const toMatches = sameFileTargets.length > 0
          ? sameFileTargets
          : resolveCandidates(rawTo, undefined, targetKinds);
        for (const fromSymbol of fromMatches) {
          for (const toSymbol of toMatches) {
            addEdge(fromSymbol.qualifiedName, toSymbol.qualifiedName, kind);
          }
        }
      }

      function collectTypeRefs(node: ts.Node, from: string, filePath: string): void {
        if (ts.isTypeReferenceNode(node)) {
          const name = node.typeName.getText();
          addResolvedEdges(from, name, "references", filePath, ["type", "interface", "class"]);
          if (ts.isQualifiedName(node.typeName)) {
            const left = node.typeName.left;
            if (ts.isIdentifier(left)) {
              addResolvedEdges(from, left.getText(), "references", filePath, ["type", "interface", "class"]);
            }
          }
        }
        ts.forEachChild(node, (n) => collectTypeRefs(n, from, filePath));
      }

      /**
       * Like addResolvedEdges, but only links to targets with the given
       * React role (same-file targets preferred, as elsewhere).
       */
      function addReactEdges(
        rawFrom: string,
        rawTo: string,
        kind: DependencyEdgeKind,
        filePath: string,
        targetRole: ReactSymbolRole,
      ): void {
        const hasRole = (symbol: IndexedSymbol): boolean => symbol.react?.role === targetRole;
        const fromMatches = resolveCandidates(rawFrom, filePath);
        const sameFileTargets = resolveCandidates(rawTo, filePath).filter(hasRole);
        const toMatches = sameFileTargets.length > 0
          ? sameFileTargets
          : resolveCandidates(rawTo).filter(hasRole);
        for (const fromSymbol of fromMatches) {
          for (const toSymbol of toMatches) {
            addEdge(fromSymbol.qualifiedName, toSymbol.qualifiedName, kind);
          }
        }
      }

      /** Edges for a JSX tag (`<Foo>`, `<Ctx.Provider>`, `<Ctx>`) or `createElement(Foo)`. */
      function addJsxTagEdges(tag: ts.Node, from: string, filePath: string): void {
        if (ts.isIdentifier(tag)) {
          // Lowercase tags are intrinsic elements (<div>), not components.
          if (!isComponentName(tag.text)) return;
          addReactEdges(from, tag.text, "renders", filePath, "component");
          // React 19 lets a context be rendered directly as its provider.
          addReactEdges(from, tag.text, "provides", filePath, "context");
          return;
        }
        if (ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.expression)) {
          const member = tag.name.text;
          if (member === "Provider") {
            addReactEdges(from, tag.expression.text, "provides", filePath, "context");
          } else if (member === "Consumer") {
            addReactEdges(from, tag.expression.text, "consumes", filePath, "context");
          }
        }
      }

      /**
       * Collect call, hook, context and JSX edges from `node`. `renderFrom`
       * is the symbol JSX edges are attributed to; it differs from `from`
       * inside class components, where JSX in `render()` belongs to the class.
       */
      function collectCalls(
        node: ts.Node,
        from: string,
        filePath: string,
        renderFrom: string = from,
      ): void {
        if (ts.isCallExpression(node)) {
          const expr = node.expression;
          if (ts.isIdentifier(expr)) {
            if (isHookName(expr.text)) {
              addReactEdges(from, expr.text, "uses_hook", filePath, "hook");
            } else {
              addResolvedEdges(from, expr.getText(), "calls", filePath, ["function", "class", "variable"]);
            }
          }
          const callee = getCalleeName(expr);
          const firstArg = node.arguments[0];
          if (callee && firstArg && ts.isIdentifier(firstArg)) {
            if (CONTEXT_READERS.has(callee)) {
              addReactEdges(from, firstArg.text, "consumes", filePath, "context");
            } else if (callee === "createElement") {
              addJsxTagEdges(firstArg, renderFrom, filePath);
            }
          }
        }
        if (ts.isNewExpression(node)) {
          const expr = node.expression;
          if (ts.isIdentifier(expr)) {
            addResolvedEdges(from, expr.getText(), "calls", filePath, ["class", "function"]);
          }
        }
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          addJsxTagEdges(node.tagName, renderFrom, filePath);
        }
        ts.forEachChild(node, (n) => collectCalls(n, from, filePath, renderFrom));
      }

      function isComponentClassSymbol(name: string, filePath: string): boolean {
        return resolveCandidates(name, filePath, ["class"])
          .some((symbol) => symbol.react?.role === "component");
      }

      for (const [filePath, content] of projectFiles) {
        const fullPath = path.join(rootDir, filePath);
        const sourceFile = astCache.get(filePath) ?? ts.createSourceFile(
          fullPath,
          content,
          ts.ScriptTarget.Latest,
          true,
        );

        let currentClass: string | null = null;
        // Set while inside a class component, so JSX rendered from its
        // methods (usually `render()`) is attributed to the class itself.
        let currentRenderOwner: string | null = null;

        function visitClassNode(
          node: ts.ClassDeclaration | ts.ClassExpression,
          name: string,
        ): void {
          const prevClass = currentClass;
          const prevRenderOwner = currentRenderOwner;
          currentClass = name;
          currentRenderOwner = isComponentClassSymbol(name, filePath) ? name : null;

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
                addResolvedEdges(name, target, kind, filePath, ["class", "interface"]);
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
              collectTypeRefs(node, from, filePath);
              collectCalls(node, from, filePath, currentRenderOwner ?? from);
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
              collectTypeRefs(node, from, filePath);
              collectCalls(node, from, filePath, currentRenderOwner ?? from);
            }
            return;
          }

          if (ts.isFunctionDeclaration(node) && node.name) {
            const name = node.name.getText(sourceFile);
            const from = currentClass ? `${currentClass}.${name}` : name;
            if (resolveCandidates(from, filePath).length > 0) {
              collectTypeRefs(node, from, filePath);
              collectCalls(node, from, filePath);
            }
            return;
          }

          if (ts.isVariableStatement(node)) {
            for (const decl of node.declarationList.declarations) {
              const init = decl.initializer;
              if (!ts.isIdentifier(decl.name) || !init) continue;

              if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
                const name = decl.name.getText(sourceFile);
                if (resolveCandidates(name, filePath).length > 0) {
                  collectTypeRefs(decl, name, filePath);
                  collectCalls(decl, name, filePath);
                }
              } else if (ts.isClassExpression(init)) {
                const name = decl.name.getText(sourceFile);
                visitClassNode(init, name);
              } else {
                // memo/forwardRef-wrapped components and createContext()
                // variables: only indexed ones resolve, other calls are skipped.
                const name = decl.name.getText(sourceFile);
                if (resolveCandidates(name, filePath).length > 0) {
                  collectTypeRefs(decl, name, filePath);
                  collectCalls(decl, name, filePath);
                }
              }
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
