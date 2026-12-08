import { formatKindLabel, type KindLabelSource } from "../shared/graph-symbols.js";
import type { IndexedSymbol } from "./types.js";

/**
 * Kind label for agent-facing output: the symbol's framework role (e.g. a
 * React `component`, `hook`, `context`, `route` or `store`) when it has one,
 * otherwise its syntactic kind; `client component` and `server action` for
 * symbols under a `use client` or `use server` directive.
 */
export function getSymbolKindLabel(symbol: KindLabelSource & { kind: string }): string {
  return formatKindLabel(symbol);
}

/**
 * Name without the disambiguation suffix: "Button", not
 * "Button#function@src/a.tsx:3", for output that shows the location anyway.
 */
export function getSymbolBaseName(symbol: IndexedSymbol): string {
  return symbol.originalQualifiedName ?? symbol.qualifiedName;
}

function dedupe(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

/**
 * Human-facing name for one of several same-named symbols. Uses the kind
 * label (role when present), so it matches how agent output labels the
 * symbol; `labelCount` is how many of the group share that label.
 */
function buildDisplayName(
  baseName: string,
  symbol: IndexedSymbol,
  labelCount: number,
  distinctFileCount: number,
): string {
  const label = getSymbolKindLabel(symbol);
  if (distinctFileCount > 1) {
    return `${baseName} (${label} in ${symbol.filePath}:${symbol.startLine})`;
  }

  if (labelCount === 1) {
    return `${baseName} (${label})`;
  }

  return `${baseName} (${label}:${symbol.startLine})`;
}

function buildQualifiedName(
  baseName: string,
  symbol: IndexedSymbol,
  kindCount: number,
  distinctFileCount: number,
): string {
  if (distinctFileCount > 1) {
    return `${baseName}#${symbol.kind}@${symbol.filePath}:${symbol.startLine}`;
  }

  if (kindCount === 1) {
    return `${baseName}#${symbol.kind}`;
  }

  return `${baseName}#${symbol.kind}:${symbol.startLine}`;
}

function countBy(symbols: IndexedSymbol[], key: (symbol: IndexedSymbol) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const symbol of symbols) {
    const value = key(symbol);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return counts;
}

export function getSymbolDisplayName(symbol: IndexedSymbol): string {
  return symbol.displayName ?? symbol.qualifiedName;
}

export function getSymbolLookupNames(symbol: IndexedSymbol): string[] {
  return dedupe([
    symbol.qualifiedName,
    symbol.originalQualifiedName ?? "",
    symbol.displayName ?? "",
    symbol.name,
    ...(symbol.aliases ?? []),
  ]);
}

export function normalizeIndexedSymbols(
  symbolsByFile: Map<string, IndexedSymbol[]>,
): Map<string, IndexedSymbol> {
  const allSymbols = [...symbolsByFile.values()].flat();
  const groupedByBaseName = new Map<string, IndexedSymbol[]>();

  for (const symbol of allSymbols) {
    const baseName = getSymbolBaseName(symbol);
    symbol.originalQualifiedName = baseName;
    symbol.displayName = symbol.displayName ?? baseName;
    symbol.aliases = dedupe([
      symbol.name,
      baseName,
      symbol.displayName,
      ...(symbol.aliases ?? []),
    ]);
    const existing = groupedByBaseName.get(baseName);
    if (existing) {
      existing.push(symbol);
    } else {
      groupedByBaseName.set(baseName, [symbol]);
    }
  }

  for (const [baseName, group] of groupedByBaseName) {
    if (group.length < 2) continue;

    const sorted = [...group].sort((a, b) =>
      a.filePath.localeCompare(b.filePath) ||
      a.startLine - b.startLine ||
      a.kind.localeCompare(b.kind),
    );
    const kindCounts = countBy(sorted, (symbol) => symbol.kind);
    const labelCounts = countBy(sorted, getSymbolKindLabel);
    const distinctFileCount = countBy(sorted, (symbol) => symbol.filePath).size;

    for (const symbol of sorted) {
      const kindCount = kindCounts.get(symbol.kind) ?? 1;
      const labelCount = labelCounts.get(getSymbolKindLabel(symbol)) ?? 1;
      // Qualified names stay kind-based: they are stable ids (pins, annotations).
      const displayName = buildDisplayName(baseName, symbol, labelCount, distinctFileCount);
      const qualifiedName = buildQualifiedName(baseName, symbol, kindCount, distinctFileCount);

      symbol.displayName = displayName;
      symbol.aliases = dedupe([
        symbol.name,
        baseName,
        displayName,
        ...(symbol.aliases ?? []),
      ]);
      symbol.qualifiedName = qualifiedName;
    }
  }

  return new Map(allSymbols.map((symbol) => [symbol.qualifiedName, symbol]));
}
