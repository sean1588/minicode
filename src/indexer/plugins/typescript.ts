import path from "node:path";

import ts from "typescript";

import type {
  DependencyEdge,
  DependencyEdgeKind,
  IndexedSymbol,
  LanguagePlugin,
  SymbolKind,
  SymbolRole,
} from "../types.js";
import {
  detectClassRole,
  detectFunctionRole,
  isCreateContextCall,
  linkReactNode,
  unwrapComponentWrapper,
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

function isFunctionExpressionLike(
  node: ts.Expression,
): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

// -- Import bindings (for resolving which same-named symbol a file means) --

interface ImportBinding {
  /** Project-relative path of the imported module. */
  file: string;
  /** Name exported by that module; undefined for default imports. */
  importedName?: string;
}

const MODULE_SUFFIXES = ["", ".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.tsx", "/index.js", "/index.jsx"];

/** Resolve a relative module specifier to a project file, or undefined. */
function resolveModuleFile(
  fromFile: string,
  specifier: string,
  projectFiles: ReadonlyMap<string, string>,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = path.posix.join(path.posix.dirname(fromFile.replace(/\\/g, "/")), specifier);
  // NodeNext-style imports name the emitted file: "./foo.js" for foo.ts.
  const stems = [base, base.replace(/\.[cm]?jsx?$/, "")];
  for (const stem of stems) {
    for (const suffix of MODULE_SUFFIXES) {
      if (projectFiles.has(stem + suffix)) return stem + suffix;
    }
  }
  return undefined;
}

/** Local name → imported module and name, for relative imports in a file. */
function collectImportBindings(
  sourceFile: ts.SourceFile,
  filePath: string,
  projectFiles: ReadonlyMap<string, string>,
): Map<string, ImportBinding> {
  const bindings = new Map<string, ImportBinding>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const file = resolveModuleFile(filePath, statement.moduleSpecifier.text, projectFiles);
    const clause = statement.importClause;
    if (!file || !clause) continue;
    if (clause.name) bindings.set(clause.name.text, { file });
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements) {
        bindings.set(element.name.text, {
          file,
          importedName: (element.propertyName ?? element.name).text,
        });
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
          role: detectClassRole(node),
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
          const common = { name, exported, docNode: node };

          if (ts.isClassExpression(init)) {
            visitClass(init, decl, name, exported, node);
            continue;
          }

          // `memo(...)`/`forwardRef(...)`; other call wrappers (`styled.div`,
          // `debounce(fn)`) are not functions this plugin indexes.
          const wrapper = unwrapComponentWrapper(init);
          const fn = isFunctionExpressionLike(init)
            ? init
            : wrapper && isFunctionExpressionLike(wrapper.inner)
              ? wrapper.inner
              : undefined;

          if (fn) {
            const wrapperDepth = fn === init ? 0 : wrapper?.depth ?? 0;
            addSymbol(decl, {
              ...common,
              kind: "function",
              signature: extractVariableFunctionSignature(decl, fn, wrapperDepth, sourceFile),
              role: detectFunctionRole(name, fn, wrapperDepth > 0),
            });
          } else if (wrapper) {
            // `memo(Impl)`: a component that renders the wrapped one.
            addSymbol(decl, {
              ...common,
              kind: "variable",
              signature: firstLine(decl, sourceFile),
              role: { role: "component" },
            });
          } else if (isCreateContextCall(init)) {
            addSymbol(decl, {
              ...common,
              kind: "variable",
              signature: firstLine(decl, sourceFile),
              role: { role: "context" },
            });
          }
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
            role: currentClass ? undefined : detectFunctionRole(name, node, false),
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

      type TargetFilter = (symbol: IndexedSymbol) => boolean;
      const ofKinds = (...kinds: SymbolKind[]): TargetFilter =>
        (symbol) => kinds.includes(symbol.kind);
      const withRole = (role: SymbolRole): TargetFilter =>
        (symbol) => symbol.role === role;

      function resolveCandidates(rawName: string, filePath?: string): IndexedSymbol[] {
        const matches = symbolsByLookup.get(rawName) ?? [];
        return filePath === undefined
          ? matches
          : matches.filter((symbol) => symbol.filePath === filePath);
      }

      // Import bindings of the file being visited, so a reference resolves to
      // the symbol the file imports rather than every symbol with that name.
      let currentImports = new Map<string, ImportBinding>();

      /**
       * Targets for a reference to `rawTo` from `filePath`, most specific
       * first: a symbol in the same file, else the one the file imports under
       * that name, else every accepted symbol with that name.
       */
      function resolveTargets(rawTo: string, filePath: string, accept: TargetFilter): IndexedSymbol[] {
        const sameFile = resolveCandidates(rawTo, filePath).filter(accept);
        if (sameFile.length > 0) return sameFile;
        const binding = currentImports.get(rawTo);
        if (binding) {
          const imported = resolveCandidates(binding.importedName ?? rawTo, binding.file).filter(accept);
          if (imported.length > 0) return imported;
        }
        return resolveCandidates(rawTo).filter(accept);
      }

      function addResolvedEdges(
        rawFrom: string,
        rawTo: string,
        kind: DependencyEdgeKind,
        filePath: string,
        accept: TargetFilter,
      ): void {
        const toMatches = resolveTargets(rawTo, filePath, accept);
        if (toMatches.length === 0) return;
        for (const fromSymbol of resolveCandidates(rawFrom, filePath)) {
          for (const toSymbol of toMatches) {
            addEdge(fromSymbol.qualifiedName, toSymbol.qualifiedName, kind);
          }
        }
      }

      const typeTargets = ofKinds("type", "interface", "class");

      function collectTypeRefs(node: ts.Node, from: string, filePath: string): void {
        if (ts.isTypeReferenceNode(node)) {
          const name = node.typeName.getText();
          addResolvedEdges(from, name, "references", filePath, typeTargets);
          if (ts.isQualifiedName(node.typeName)) {
            const left = node.typeName.left;
            if (ts.isIdentifier(left)) {
              addResolvedEdges(from, left.getText(), "references", filePath, typeTargets);
            }
          }
        }
        ts.forEachChild(node, (n) => collectTypeRefs(n, from, filePath));
      }

      /**
       * Collect call edges plus React edges (see linkReactNode) from `node`.
       * `renderFrom` receives element edges: the class itself inside class
       * components, otherwise `from`.
       */
      function collectCalls(
        node: ts.Node,
        from: string,
        filePath: string,
        renderFrom: string = from,
      ): void {
        const link = (linkFrom: string, to: string, kind: DependencyEdgeKind, role: SymbolRole): void =>
          addResolvedEdges(linkFrom, to, kind, filePath, withRole(role));
        const isHookCall = linkReactNode(node, from, renderFrom, link);

        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && !isHookCall) {
          addResolvedEdges(from, node.expression.text, "calls", filePath, ofKinds("function", "class", "variable"));
        }
        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
          addResolvedEdges(from, node.expression.text, "calls", filePath, ofKinds("class", "function"));
        }
        ts.forEachChild(node, (n) => collectCalls(n, from, filePath, renderFrom));
      }

      function isComponentClassSymbol(name: string, filePath: string): boolean {
        return resolveCandidates(name, filePath)
          .some((symbol) => symbol.kind === "class" && symbol.role === "component");
      }

      for (const [filePath, content] of projectFiles) {
        const fullPath = path.join(rootDir, filePath);
        const sourceFile = astCache.get(filePath) ?? ts.createSourceFile(
          fullPath,
          content,
          ts.ScriptTarget.Latest,
          true,
        );
        currentImports = collectImportBindings(sourceFile, filePath, projectFiles);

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
                addResolvedEdges(name, target, kind, filePath, ofKinds("class", "interface"));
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

          // Class component fields like `renderHeader = () => <Header />`
          // are not symbols; attribute what they do to the component.
          if (ts.isPropertyDeclaration(node) && node.initializer && currentRenderOwner) {
            collectCalls(node.initializer, currentRenderOwner, filePath);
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
              const name = decl.name.text;

              if (ts.isClassExpression(init)) {
                visitClassNode(init, name);
                continue;
              }
              // Same initializer shapes indexFile turns into symbols; any
              // other variable (e.g. `const Status = makeEnum()` beside
              // `type Status`) must not borrow a same-named symbol's edges.
              const wrapper = unwrapComponentWrapper(init);
              if (!isFunctionExpressionLike(init) && !wrapper && !isCreateContextCall(init)) continue;
              if (resolveCandidates(name, filePath).length === 0) continue;

              collectTypeRefs(decl, name, filePath);
              collectCalls(decl, name, filePath);
              if (wrapper && ts.isIdentifier(wrapper.inner)) {
                addResolvedEdges(name, wrapper.inner.text, "renders", filePath, withRole("component"));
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
