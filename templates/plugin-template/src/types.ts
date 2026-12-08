/**
 * Minimal type definitions for minicode plugins.
 * Must match minicode's IndexedSymbol and LanguagePlugin interfaces.
 */
export type SymbolKind =
  | "function"
  | "class"
  | "interface"
  | "type"
  | "variable"
  | "method";

/** Framework role, e.g. "component" | "hook" | "context" | "route" | "store"; plugins may define their own. */
export type SymbolRole = "component" | "hook" | "context" | "route" | "store" | (string & {});

export interface IndexedSymbol {
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  filePath: string;
  startLine: number;
  endLine: number;
  signature: string;
  exported: boolean;
  dependencies: string[];
  docComment?: string;
  /** Framework role; shown in place of kind. */
  role?: SymbolRole;
  /** Named framework APIs the symbol uses, e.g. the hooks a component calls. */
  uses?: string[];
  /** A directive that changes where the symbol runs, e.g. "use client". */
  directive?: string;
}

export interface DependencyEdge {
  from: string;
  to: string;
  kind:
    | "calls"
    | "imports"
    | "extends"
    | "implements"
    | "references"
    | "renders"
    | "uses"
    | "provides"
    | "consumes";
}

export interface LanguagePlugin {
  name: string;
  extensions: string[];
  canIndex(filePath: string): boolean;
  indexFile(
    filePath: string,
    content: string,
    context?: { dependencies?: ReadonlySet<string> },
  ): IndexedSymbol[];
  resolveDependencies?(
    symbols: IndexedSymbol[],
    projectFiles: Map<string, string>,
    context?: { workspacePackages: ReadonlySet<string> },
  ): DependencyEdge[];
}
