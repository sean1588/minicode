import type { ToolDefinition } from "@sean.holung/minicode-sdk";
import { expectOptionalNumber } from "@sean.holung/minicode-sdk";
import { getSymbolBaseName, getSymbolDisplayName, getSymbolKindLabel } from "../indexer/symbol-names.js";
import type { DependencyEdge, IndexedSymbol, ProjectIndex } from "../indexer/types.js";
import { REACT_EDGE_KINDS, findRootComponents } from "../shared/react-graph.js";
import {
  formatAmbiguousSymbolMatches,
  resolveSymbolInput,
} from "../shared/symbol-resolution.js";

const DEFAULT_DEPTH = 3;
const MAX_DEPTH = 10;
const MAX_TREE_LINES = 150;
const MAX_LISTED = 40;

interface ReactEdgeIndex {
  outgoing: Map<string, DependencyEdge[]>;
  incoming: Map<string, DependencyEdge[]>;
}

function buildReactEdgeIndex(edges: DependencyEdge[]): ReactEdgeIndex {
  const outgoing = new Map<string, DependencyEdge[]>();
  const incoming = new Map<string, DependencyEdge[]>();
  for (const edge of edges) {
    if (!REACT_EDGE_KINDS.has(edge.kind)) continue;
    const out = outgoing.get(edge.from);
    if (out) out.push(edge); else outgoing.set(edge.from, [edge]);
    const inc = incoming.get(edge.to);
    if (inc) inc.push(edge); else incoming.set(edge.to, [edge]);
  }
  return { outgoing, incoming };
}

function targetsOf(index: ReactEdgeIndex, from: string, kind: DependencyEdge["kind"]): string[] {
  return (index.outgoing.get(from) ?? []).filter((e) => e.kind === kind).map((e) => e.to);
}

function sourcesOf(index: ReactEdgeIndex, to: string, kind: DependencyEdge["kind"]): string[] {
  return (index.incoming.get(to) ?? []).filter((e) => e.kind === kind).map((e) => e.from);
}

function location(symbol: IndexedSymbol): string {
  return `${symbol.filePath}:${symbol.startLine}`;
}

function nameOf(projectIndex: ProjectIndex, qualifiedName: string): string {
  const symbol = projectIndex.symbols.get(qualifiedName);
  return symbol ? getSymbolDisplayName(symbol) : qualifiedName;
}

function listNames(projectIndex: ProjectIndex, ids: string[]): string {
  return ids.map((id) => nameOf(projectIndex, id)).join(", ");
}

/**
 * One-line summary of what a component uses: hooks, provided contexts, and
 * consumed contexts and stores. A store called like a hook (Zustand's
 * `useBearStore()`) is listed once, as consumed.
 */
function describeUsage(
  projectIndex: ProjectIndex,
  index: ReactEdgeIndex,
  symbol: IndexedSymbol,
): string {
  const parts: string[] = [];
  const consumes = targetsOf(index, symbol.qualifiedName, "consumes");
  const consumedNames = new Set(consumes.map((id) => projectIndex.symbols.get(id)?.name ?? id));
  const hooks = (symbol.uses ?? []).filter((hook) => !consumedNames.has(hook));
  if (hooks.length > 0) parts.push(`hooks: ${hooks.join(", ")}`);
  const provides = targetsOf(index, symbol.qualifiedName, "provides");
  if (provides.length > 0) parts.push(`provides: ${listNames(projectIndex, provides)}`);
  if (consumes.length > 0) parts.push(`consumes: ${listNames(projectIndex, consumes)}`);
  return parts.length > 0 ? ` — ${parts.join(" · ")}` : "";
}

/** `route /users`, `Header`, `Counter [client]`: a tree line's name. */
function treeName(symbol: IndexedSymbol): string {
  const role = symbol.role && symbol.role !== "component" ? `${symbol.role} ` : "";
  const directive = symbol.directive === "use client" ? " [client]" : "";
  return `${role}${getSymbolBaseName(symbol)}${directive}`;
}

function formatComponentTree(
  projectIndex: ProjectIndex,
  index: ReactEdgeIndex,
  root: IndexedSymbol,
  depth: number,
): string {
  const lines: string[] = [];
  // Components whose children were listed, with the shallowest level they
  // were listed at. A repeat at that level or deeper adds nothing (the
  // earlier listing went at least as deep), so it collapses; a repeat
  // nearer the root can show levels the earlier listing cut off.
  const expandedAt = new Map<string, number>();
  let truncated = false;

  function visit(id: string, level: number, ancestors: Set<string>): void {
    if (lines.length >= MAX_TREE_LINES) {
      truncated = true;
      return;
    }
    const indent = "  ".repeat(level);
    const symbol = projectIndex.symbols.get(id);
    if (!symbol) {
      lines.push(`${indent}- ${id}`);
      return;
    }
    const label = `${indent}- ${treeName(symbol)} (${location(symbol)})`;
    if (ancestors.has(id)) {
      lines.push(`${label} [recursive]`);
      return;
    }
    const children = targetsOf(index, id, "renders");
    const listedAt = expandedAt.get(id);
    if (listedAt !== undefined && listedAt <= level && children.length > 0) {
      lines.push(`${label} [subtree shown above]`);
      return;
    }
    lines.push(`${label}${describeUsage(projectIndex, index, symbol)}`);
    if (children.length === 0) return;
    if (level >= depth) {
      lines.push(`${indent}  … renders ${children.length} more (increase depth to expand)`);
      return;
    }
    expandedAt.set(id, Math.min(level, listedAt ?? level));
    const nextAncestors = new Set(ancestors).add(id);
    for (const child of children) {
      visit(child, level + 1, nextAncestors);
    }
  }

  visit(root.qualifiedName, 0, new Set());

  const renderedBy = sourcesOf(index, root.qualifiedName, "renders");
  const header = [
    `# ${root.role === "route" ? "Route" : "Component"} tree of ${getSymbolDisplayName(root)} (depth ${depth})`,
    renderedBy.length > 0
      ? `Rendered by: ${listNames(projectIndex, renderedBy)}`
      : "Rendered by: (none found — a root component or rendered dynamically)",
    "",
  ];
  const footer = truncated
    ? ["", `… output capped at ${MAX_TREE_LINES} lines; call again on a subtree or with a smaller depth.`]
    : [];
  return [...header, ...lines, ...footer].join("\n");
}

function formatHook(
  projectIndex: ProjectIndex,
  index: ReactEdgeIndex,
  hook: IndexedSymbol,
): string {
  const usedBy = sourcesOf(index, hook.qualifiedName, "uses");
  const consumes = targetsOf(index, hook.qualifiedName, "consumes");
  return [
    `# Hook ${getSymbolDisplayName(hook)} (${location(hook)})`,
    `Calls hooks: ${hook.uses?.join(", ") || "(none)"}`,
    `Consumes contexts: ${consumes.length > 0 ? listNames(projectIndex, consumes) : "(none)"}`,
    `Used by: ${usedBy.length > 0 ? listNames(projectIndex, usedBy) : "(no callers found in the project)"}`,
  ].join("\n");
}

function formatStore(
  projectIndex: ProjectIndex,
  index: ReactEdgeIndex,
  store: IndexedSymbol,
): string {
  const readers = sourcesOf(index, store.qualifiedName, "consumes");
  return [
    `# Store ${getSymbolDisplayName(store)} (${location(store)})`,
    store.signature,
    `Read by: ${readers.length > 0 ? listNames(projectIndex, readers) : "(no readers found)"}`,
  ].join("\n");
}

function formatContext(
  projectIndex: ProjectIndex,
  index: ReactEdgeIndex,
  context: IndexedSymbol,
): string {
  const providers = sourcesOf(index, context.qualifiedName, "provides");
  const consumers = sourcesOf(index, context.qualifiedName, "consumes");
  return [
    `# Context ${getSymbolDisplayName(context)} (${location(context)})`,
    `Provided by: ${providers.length > 0 ? listNames(projectIndex, providers) : "(no providers found)"}`,
    `Consumed by: ${consumers.length > 0 ? listNames(projectIndex, consumers) : "(no consumers found)"}`,
  ].join("\n");
}

function listSymbols(symbols: IndexedSymbol[], describe: (symbol: IndexedSymbol) => string = () => ""): string[] {
  const lines = symbols
    .slice(0, MAX_LISTED)
    .map((symbol) => `- ${getSymbolDisplayName(symbol)} (${location(symbol)})${describe(symbol)}`);
  if (symbols.length > MAX_LISTED) lines.push(`… and ${symbols.length - MAX_LISTED} more`);
  return lines;
}

function formatOverview(projectIndex: ProjectIndex, index: ReactEdgeIndex): string {
  const byRole = new Map<string, IndexedSymbol[]>();
  for (const symbol of projectIndex.symbols.values()) {
    if (!symbol.role) continue;
    const list = byRole.get(symbol.role);
    if (list) list.push(symbol); else byRole.set(symbol.role, [symbol]);
  }
  const routes = byRole.get("route") ?? [];
  const components = byRole.get("component") ?? [];
  const hooks = byRole.get("hook") ?? [];
  const contexts = byRole.get("context") ?? [];
  const stores = byRole.get("store") ?? [];
  const counts = [
    ...(routes.length > 0 ? [`${routes.length} routes`] : []),
    `${components.length} components`,
    `${hooks.length} hooks`,
    `${contexts.length} contexts`,
    ...(stores.length > 0 ? [`${stores.length} stores`] : []),
  ];
  const heading = `# React overview: ${counts.join(", ")}`;
  const storeLines = stores.length > 0
    ? ["", "Stores:", ...listSymbols(stores, (store) => ` — read by ${sourcesOf(index, store.qualifiedName, "consumes").length}`)]
    : [];

  if (components.length === 0 && routes.length === 0) {
    if (hooks.length === 0 && contexts.length === 0 && stores.length === 0) {
      return "No React components, hooks, or contexts found in the project index.";
    }
    return [
      heading,
      ...(contexts.length > 0 ? ["", "Contexts:", ...listSymbols(contexts)] : []),
      ...(hooks.length > 0 ? ["", "Hooks:", ...listSymbols(hooks)] : []),
      ...storeLines,
      "",
      "Call get_component_tree with a hook, context or store name to see who uses it.",
    ].join("\n");
  }

  const roots = findRootComponents(
    [...routes, ...components].map((symbol) => symbol.qualifiedName),
    (id) => targetsOf(index, id, "renders"),
  )
    .map((id) => projectIndex.symbols.get(id))
    .filter((symbol): symbol is IndexedSymbol => symbol !== undefined);
  const lines = roots.slice(0, MAX_LISTED).map((symbol) =>
    `- ${symbol.role === "route" ? "route " : ""}${getSymbolDisplayName(symbol)} (${location(symbol)}) — renders ${targetsOf(index, symbol.qualifiedName, "renders").length}`,
  );
  if (roots.length > MAX_LISTED) lines.push(`… and ${roots.length - MAX_LISTED} more`);
  return [
    heading,
    "",
    `Root ${routes.length > 0 ? "routes and components" : "components"} (not rendered by any other in the project; one per render cycle):`,
    ...lines,
    ...storeLines,
    "",
    `Call get_component_tree with a ${routes.length > 0 ? "route path or " : ""}component name to see its render tree.`,
  ].join("\n");
}

export function createGetComponentTreeTool(
  projectIndex: ProjectIndex,
): ToolDefinition {
  return {
    name: "get_component_tree",
    traits: { symbolInput: true, structural: true, stateSensitive: true },
    description:
      "React structure: for a component or route (by path, e.g. '/users/:id'), its render tree (which routes and components it renders, recursively) with the hooks, contexts and stores each one uses. For a hook, which components use it; for a context, who provides and consumes it; for a store, who reads it. Omit name for an overview of root routes and components. Prefer over reading component files one by one.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "Component, route path, hook, context, or store name. Omit for an overview.",
        },
        depth: {
          type: "number",
          description: `How many levels of rendered children to expand. Default ${DEFAULT_DEPTH}, max ${MAX_DEPTH}.`,
        },
      },
      additionalProperties: false,
    },
    execute: async (input: Record<string, unknown>): Promise<string> => {
      const rawName = typeof input.name === "string" ? input.name.trim() : "";
      const requestedDepth = expectOptionalNumber(input, "depth") ?? DEFAULT_DEPTH;
      const depth = Math.max(1, Math.min(MAX_DEPTH, Math.floor(requestedDepth)));
      const index = buildReactEdgeIndex(projectIndex.dependencyEdges);

      if (rawName.length === 0) {
        return formatOverview(projectIndex, index);
      }

      const resolution = resolveSymbolInput(projectIndex, rawName);
      if (resolution.status === "missing") {
        return `Symbol "${rawName}" not found in the project index.`;
      }
      if (resolution.status === "ambiguous") {
        return formatAmbiguousSymbolMatches("get_component_tree", rawName, resolution.matches);
      }
      const symbol = resolution.symbol;

      switch (symbol.role) {
        case "component":
        case "route":
          return formatComponentTree(projectIndex, index, symbol, depth);
        case "store":
          return formatStore(projectIndex, index, symbol);
        case "hook":
          return formatHook(projectIndex, index, symbol);
        case "context":
          return formatContext(projectIndex, index, symbol);
        default:
          return `"${getSymbolDisplayName(symbol)}" (${getSymbolKindLabel(symbol)}) is not a React component, route, hook, context, or store. Use get_dependencies or find_references instead.`;
      }
    },
  };
}
