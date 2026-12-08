/**
 * Symbol kinds extracted by language plugins.
 */
export type SymbolKind =
  | "function"
  | "class"
  | "interface"
  | "type"
  | "variable"
  | "method";

/**
 * A framework-level role a language plugin may assign on top of the
 * syntactic `kind`. Plugins define their own vocabulary; the built-in
 * TypeScript plugin emits `component`, `hook`, `context`, `route` and `store`
 * for React code.
 * Consumers treat unknown roles as display labels.
 */
export type SymbolRole = "component" | "hook" | "context" | "route" | "store" | (string & {});

/**
 * A single symbol extracted from source code (function, class, interface, etc.).
 */
export interface IndexedSymbol {
  name: string;
  qualifiedName: string;
  originalQualifiedName?: string;
  displayName?: string;
  aliases?: string[];
  kind: SymbolKind;
  filePath: string;
  startLine: number;
  endLine: number;
  signature: string;
  exported: boolean;
  dependencies: string[];
  /** JSDoc, docstring, or other doc comment when present. */
  docComment?: string;
  /**
   * Framework role (see SymbolRole), when the plugin detects one. Shown in
   * place of `kind` in agent-facing output (e.g. `- Header (component)`).
   */
  role?: SymbolRole;
  /**
   * Named framework APIs this symbol uses, in first-use order, including ones
   * with no symbol in the index. For React: the hooks it calls (`useState`,
   * `useAuth`, ...). Project-defined targets are also linked by `uses` edges.
   */
  uses?: string[];
  /**
   * A directive that changes where the symbol runs, as written in the source
   * (React: `use client` for client components, `use server` for server
   * actions). Shown beside the role (e.g. `- Button (client component)`).
   */
  directive?: string;
}

/**
 * Edge kinds for the dependency graph.
 */
export type DependencyEdgeKind =
  | "calls"
  | "imports"
  | "extends"
  | "implements"
  | "references"
  /** UI composition: a component renders another (React: `<Child />`, `createElement(Child)`). */
  | "renders"
  /** A framework-level use, replacing `calls` for such targets (React: calling a project hook, `useAuth()`). */
  | "uses"
  /** A symbol makes a shared value available to its subtree (React: `<AuthContext.Provider>`, `<AuthContext>`). */
  | "provides"
  /** A symbol reads a provided value (React: `useContext(AuthContext)`, `use(AuthContext)`). */
  | "consumes";

/**
 * A directed edge between two symbols in the dependency graph.
 */
export interface DependencyEdge {
  from: string;
  to: string;
  kind: DependencyEdgeKind;
}

/** What the host knows about the workspace, passed to `resolveDependencies`. */
export interface DependencyResolutionContext {
  /**
   * Names of the workspace's own packages, from its package.json files. In a
   * monorepo, `import { X } from "@acme/ui"` may name a project symbol;
   * imports from any other package can't.
   */
  workspacePackages: ReadonlySet<string>;
}

/** What the host knows about the workspace, passed to `indexFile`. */
export interface IndexFileContext {
  /**
   * Packages the workspace depends on, from its package.json files
   * (dependencies, devDependencies, peerDependencies). Lets a plugin apply a
   * framework's file conventions (Next.js `pages/`) only where it is used.
   */
  dependencies?: ReadonlySet<string>;
}

/**
 * Contract for language-specific indexer plugins.
 *
 * `indexFile` and `resolveDependencies` may return either a value or a Promise;
 * the host awaits the result, so plugins backed by async sources (LSP, network,
 * WASM parsers with async init) can return promises while sync plugins continue
 * to return arrays directly.
 */
export interface LanguagePlugin {
  name: string;
  extensions: string[];
  canIndex(filePath: string): boolean;
  indexFile(
    filePath: string,
    content: string,
    context?: IndexFileContext,
  ): IndexedSymbol[] | Promise<IndexedSymbol[]>;
  resolveDependencies?(
    symbols: IndexedSymbol[],
    projectFiles: Map<string, string>,
    context?: DependencyResolutionContext,
  ): DependencyEdge[] | Promise<DependencyEdge[]>;
}

/**
 * Result of code map generation.
 */
export interface CodeMapResult {
  text: string;
  shownCount: number;
  totalCount: number;
}

/**
 * Queryable project index built from plugin output.
 */
export interface ProjectIndex {
  symbols: Map<string, IndexedSymbol>;
  files: Map<string, IndexedSymbol[]>;
  dependencyEdges: DependencyEdge[];
  plugins: LanguagePlugin[];
  projectFiles: Map<string, string>;
  workspaceRoot: string;

  getSymbol(name: string): IndexedSymbol | undefined;
  getSymbolMatches(name: string): IndexedSymbol[];
  getSymbolsInFile(filePath: string): IndexedSymbol[];
  getDependencyCone(symbolName: string, depth?: number): IndexedSymbol[];
  getCodeMap(tokenBudget?: number, focusSymbols?: Set<string>): CodeMapResult;

  /** Find the shortest path between two symbols in the dependency graph. Returns the ordered list of symbols along the path, or empty array if no path exists. */
  findPath(fromSymbol: string, toSymbol: string, maxDepth?: number): IndexedSymbol[];

  /** Trace a symbol back to its entry point(s) — symbols with no inbound edges. Returns paths from the symbol to each reachable entry point. */
  findPathToEntryPoint(symbolName: string, maxDepth?: number): IndexedSymbol[][];

  /** Re-index a file after it has been modified. Updates symbols and dependency edges. */
  reindexFile(filePath: string, content: string): Promise<void>;

  /** Re-scan the workspace from disk and rebuild indexed files, symbols, and dependency edges in place. */
  refreshFromWorkspace(): Promise<void>;
}
