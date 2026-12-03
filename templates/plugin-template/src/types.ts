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
  /** Framework role, e.g. "component" | "hook" | "context"; shown in place of kind. */
  role?: string;
  /** Named framework APIs the symbol uses, e.g. the hooks a component calls. */
  uses?: string[];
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
  indexFile(filePath: string, content: string): IndexedSymbol[];
  resolveDependencies?(
    symbols: IndexedSymbol[],
    projectFiles: Map<string, string>,
  ): DependencyEdge[];
}
