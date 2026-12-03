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
 * The role a symbol plays in a React codebase, detected syntactically:
 * - `component`: a capitalized function or class that renders JSX, is wrapped
 *   in `memo`/`forwardRef`, or extends `Component`/`PureComponent`.
 * - `hook`: a function whose name starts with `use` followed by an uppercase
 *   letter or digit (the React hook naming convention).
 * - `context`: a variable initialized with `createContext(...)`.
 */
export type ReactSymbolRole = "component" | "hook" | "context";

/**
 * React-specific metadata attached to a symbol by language plugins that
 * understand JSX. Absent for symbols with no React role.
 */
export interface ReactSymbolInfo {
  role: ReactSymbolRole;
  /**
   * Hooks called directly in this symbol's body, in first-call order and
   * deduplicated. Includes hooks from outside the project (e.g. `useState`)
   * that have no symbol of their own in the index.
   */
  hooks?: string[];
}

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
  /** React role and hook usage, when the symbol is a component, hook, or context. */
  react?: ReactSymbolInfo;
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
  /** A component renders another component via JSX (`<Child />`). */
  | "renders"
  /** A function calls a hook defined in the project (`useAuth()`). Replaces `calls` for hook targets. */
  | "uses_hook"
  /** A component renders a context provider (`<AuthContext.Provider>` or `<AuthContext>`). */
  | "provides"
  /** A function reads a context (`useContext(AuthContext)` or `use(AuthContext)`). */
  | "consumes";

/**
 * A directed edge between two symbols in the dependency graph.
 */
export interface DependencyEdge {
  from: string;
  to: string;
  kind: DependencyEdgeKind;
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
  ): IndexedSymbol[] | Promise<IndexedSymbol[]>;
  resolveDependencies?(
    symbols: IndexedSymbol[],
    projectFiles: Map<string, string>,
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
