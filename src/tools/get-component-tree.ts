import type { ToolDefinition } from "@sean.holung/minicode-sdk";
import { expectOptionalNumber } from "@sean.holung/minicode-sdk";
import { getSymbolDisplayName } from "../indexer/symbol-names.js";
import type { DependencyEdge, IndexedSymbol, ProjectIndex } from "../indexer/types.js";
import {
  formatAmbiguousSymbolMatches,
  resolveSymbolInput,
} from "../shared/symbol-resolution.js";

const DEFAULT_DEPTH = 3;
const MAX_DEPTH = 10;
const MAX_TREE_LINES = 150;
const MAX_LISTED = 40;

/** Whether the index holds any React components, hooks, or contexts. */
export function hasReactSymbols(projectIndex: ProjectIndex): boolean {
  for (const symbol of projectIndex.symbols.values()) {
    if (symbol.react) return true;
  }
  return false;
}

interface ReactEdgeIndex {
  outgoing: Map<string, DependencyEdge[]>;
  incoming: Map<string, DependencyEdge[]>;
}

const REACT_EDGE_KINDS = new Set(["renders", "uses_hook", "provides", "consumes"]);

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

/** One-line summary of what a component uses: hooks, provided and consumed contexts. */
function describeUsage(
  projectIndex: ProjectIndex,
  index: ReactEdgeIndex,
  symbol: IndexedSymbol,
): string {
  const parts: string[] = [];
  const hooks = symbol.react?.hooks ?? [];
  if (hooks.length > 0) parts.push(`hooks: ${hooks.join(", ")}`);
  const provides = targetsOf(index, symbol.qualifiedName, "provides");
  if (provides.length > 0) parts.push(`provides: ${listNames(projectIndex, provides)}`);
  const consumes = targetsOf(index, symbol.qualifiedName, "consumes");
  if (consumes.length > 0) parts.push(`consumes: ${listNames(projectIndex, consumes)}`);
  return parts.length > 0 ? ` — ${parts.join(" · ")}` : "";
}

function formatComponentTree(
  projectIndex: ProjectIndex,
  index: ReactEdgeIndex,
  root: IndexedSymbol,
  depth: number,
): string {
  const lines: string[] = [];
  const expanded = new Set<string>();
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
    const label = `${indent}- ${getSymbolDisplayName(symbol)} (${location(symbol)})`;
    if (ancestors.has(id)) {
      lines.push(`${label} [recursive]`);
      return;
    }
    const children = targetsOf(index, id, "renders");
    if (expanded.has(id) && children.length > 0) {
      lines.push(`${label} [subtree shown above]`);
      return;
    }
    lines.push(`${label}${describeUsage(projectIndex, index, symbol)}`);
    expanded.add(id);
    if (children.length === 0) return;
    if (level >= depth) {
      lines.push(`${indent}  … renders ${children.length} more (increase depth to expand)`);
      return;
    }
    const nextAncestors = new Set(ancestors).add(id);
    for (const child of children) {
      visit(child, level + 1, nextAncestors);
    }
  }

  visit(root.qualifiedName, 0, new Set());

  const renderedBy = sourcesOf(index, root.qualifiedName, "renders");
  const header = [
    `# Component tree of ${getSymbolDisplayName(root)} (depth ${depth})`,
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
  const usedBy = sourcesOf(index, hook.qualifiedName, "uses_hook");
  const consumes = targetsOf(index, hook.qualifiedName, "consumes");
  return [
    `# Hook ${getSymbolDisplayName(hook)} (${location(hook)})`,
    `Calls hooks: ${hook.react?.hooks?.join(", ") || "(none)"}`,
    `Consumes contexts: ${consumes.length > 0 ? listNames(projectIndex, consumes) : "(none)"}`,
    `Used by: ${usedBy.length > 0 ? listNames(projectIndex, usedBy) : "(no callers found in the project)"}`,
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

function formatOverview(projectIndex: ProjectIndex, index: ReactEdgeIndex): string {
  const components: IndexedSymbol[] = [];
  let hookCount = 0;
  let contextCount = 0;
  for (const symbol of projectIndex.symbols.values()) {
    if (symbol.react?.role === "component") components.push(symbol);
    else if (symbol.react?.role === "hook") hookCount += 1;
    else if (symbol.react?.role === "context") contextCount += 1;
  }
  if (components.length === 0) {
    return "No React components found in the project index.";
  }

  const roots = components
    .filter((c) => sourcesOf(index, c.qualifiedName, "renders").length === 0)
    .sort((a, b) =>
      targetsOf(index, b.qualifiedName, "renders").length -
        targetsOf(index, a.qualifiedName, "renders").length ||
      a.filePath.localeCompare(b.filePath),
    );
  const shown = roots.slice(0, MAX_LISTED);
  const lines = shown.map((c) => {
    const childCount = targetsOf(index, c.qualifiedName, "renders").length;
    return `- ${getSymbolDisplayName(c)} (${location(c)}) — renders ${childCount}`;
  });
  if (roots.length > shown.length) {
    lines.push(`… and ${roots.length - shown.length} more`);
  }
  return [
    `# React overview: ${components.length} components, ${hookCount} hooks, ${contextCount} contexts`,
    "",
    "Root components (not rendered by any other component in the project):",
    ...lines,
    "",
    "Call get_component_tree with a component name to see its render tree.",
  ].join("\n");
}

export function createGetComponentTreeTool(
  projectIndex: ProjectIndex,
): ToolDefinition {
  return {
    name: "get_component_tree",
    description:
      "React structure: for a component, its render tree (which components it renders, recursively) with the hooks and contexts each one uses. For a hook, which components use it; for a context, who provides and consumes it. Omit name for an overview of root components. Prefer over reading component files one by one.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "Component, hook, or context name. Omit to list root components.",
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

      switch (symbol.react?.role) {
        case "component":
          return formatComponentTree(projectIndex, index, symbol, depth);
        case "hook":
          return formatHook(projectIndex, index, symbol);
        case "context":
          return formatContext(projectIndex, index, symbol);
        default:
          return `"${getSymbolDisplayName(symbol)}" (${symbol.kind}) is not a React component, hook, or context. Use get_dependencies or find_references instead.`;
      }
    },
  };
}
