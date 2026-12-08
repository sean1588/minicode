// react-graph.ts — Pure helpers for React structure in the graph: the React
// role filter, hook chips, and the roots of a component hierarchy.
// Kept free of browser globals so it can be unit tested.

import type { GraphSelectionEdgeLike } from "./graph-selection.js";

export const REACT_EDGE_KINDS: ReadonlySet<string> = new Set([
  "renders",
  "uses",
  "provides",
  "consumes",
]);

/** The roles the indexer gives React symbols. */
export const REACT_ROLES: ReadonlySet<string> = new Set(["route", "component", "hook", "context", "store"]);

export interface ReactGraphNodeLike {
  /** The symbol's own name (`useAuth`), not its disambiguated display name. */
  symbolName?: string | undefined;
  role?: string | undefined;
}

export function isReactGraphNode(node: ReactGraphNodeLike | undefined): boolean {
  return node?.role !== undefined && REACT_ROLES.has(node.role);
}

/**
 * Whether a project has React structure worth the React filters or tool. The
 * indexer only assigns React roles on React evidence (a React import, JSX),
 * so any React symbol counts, a hooks-only library included.
 */
export function hasReactStructure(nodes: Iterable<ReactGraphNodeLike>): boolean {
  for (const node of nodes) {
    if (isReactGraphNode(node)) return true;
  }
  return false;
}

/**
 * Whether navigating to `ids` needs the role filter off: some id is a
 * symbol the filtered view (`viewNodes`) leaves out. Unknown ids don't
 * count, since no view could show them.
 */
export function hiddenByFilter(
  ids: readonly string[],
  viewNodes: ReadonlyMap<string, unknown>,
  allNodes: ReadonlyMap<string, unknown>,
): boolean {
  return ids.some((id) => allNodes.has(id) && !viewNodes.has(id));
}

/** The graph's React filter chips, in toolbar order. */
export const REACT_ROLE_FILTERS: ReadonlyArray<{ role: string; label: string }> = [
  { role: "route", label: "Routes" },
  { role: "component", label: "Components" },
  { role: "hook", label: "Hooks" },
  { role: "context", label: "Contexts" },
  { role: "store", label: "Stores" },
];

/** How many nodes have each React role; roles with none are absent. */
export function countReactRoles(nodes: Iterable<ReactGraphNodeLike>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    if (isReactGraphNode(node)) counts.set(node.role!, (counts.get(node.role!) ?? 0) + 1);
  }
  return counts;
}

/**
 * The nodes the role filter keeps: those with one of `roles`, or every node
 * when no role is selected (the filter is off).
 */
export function filterNodesByRole<N extends ReactGraphNodeLike>(
  nodes: ReadonlyMap<string, N>,
  roles: ReadonlySet<string>,
): Map<string, N> {
  if (roles.size === 0) return new Map(nodes);
  return new Map(
    [...nodes].filter(([, node]) => node.role !== undefined && roles.has(node.role)),
  );
}

/** The edges whose two ends are both in `nodes`. */
export function selectEdgesWithin<T extends GraphSelectionEdgeLike>(
  edges: readonly T[],
  nodes: ReadonlyMap<string, unknown>,
): T[] {
  return edges.filter((edge) => nodes.has(edge.source) && nodes.has(edge.target));
}

/** The selected roles' labels in toolbar order, lowercase: `routes`, `hooks`. */
export function roleFilterLabels(roles: ReadonlySet<string>): string[] {
  return REACT_ROLE_FILTERS
    .filter(({ role }) => roles.has(role))
    .map(({ label }) => label.toLowerCase());
}

/** Words as a prose list: `routes, components and hooks`. */
export function joinWords(words: readonly string[], conjunction: string): string {
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} ${conjunction} ${words[words.length - 1]}`;
}

export interface HookChip {
  /** Hook name as recorded by the indexer, e.g. `useAuth` or `useState`. */
  name: string;
  /** Graph node id of the project hook it resolved to, if any. */
  target?: string;
}

/**
 * Chips for the hooks a symbol uses. A name links to the hook node the
 * indexer resolved the call to (the symbol's `uses` edge), so a project with
 * two `useAuth` hooks links to the one actually called. The indexer records
 * an aliased hook (`useAuth as useSession`) under its exported name, so it
 * matches its target too. React's own hooks stay plain. A store called like
 * a hook (Zustand's `useCartStore()`) is a store the symbol reads, not a
 * hook, so it gets no chip.
 */
export function resolveHookChips<T extends GraphSelectionEdgeLike>(
  nodeId: string,
  uses: readonly string[],
  edges: readonly T[],
  nodes: ReadonlyMap<string, ReactGraphNodeLike>,
): HookChip[] {
  const targets = new Map<string, string>();
  const stores = new Set<string>();
  for (const edge of edges) {
    if (edge.source === nodeId && edge.kind === "consumes") {
      const target = nodes.get(edge.target);
      if (target?.role === "store" && target.symbolName) stores.add(target.symbolName);
    }
    if (edge.source !== nodeId || edge.kind !== "uses") continue;
    const name = nodes.get(edge.target)?.symbolName;
    if (name && !targets.has(name)) targets.set(name, edge.target);
  }
  return uses.filter((name) => !stores.has(name)).map((name) => {
    const target = targets.get(name);
    return target ? { name, target } : { name };
  });
}

/**
 * The tops of a component hierarchy, given the components and what each
 * renders (in any edge shape): components no other component renders,
 * largest trees first (by how many components they render), then by id.
 * Self-renders (recursive components) don't count. Components that only
 * cycles reach (`A` renders `B` renders `A`) get one root per cycle, so
 * every component hangs under some root.
 */
export function findRootComponents(
  componentIds: Iterable<string>,
  rendersOf: (id: string) => readonly string[],
): string[] {
  const children = new Map<string, string[]>();
  const rendered = new Set<string>();
  for (const id of componentIds) {
    const kids = rendersOf(id).filter((kid) => kid !== id);
    children.set(id, kids);
    for (const kid of kids) rendered.add(kid);
  }
  const components = [...children.keys()].sort(
    (a, b) => children.get(b)!.length - children.get(a)!.length || a.localeCompare(b),
  );

  const roots = components.filter((id) => !rendered.has(id));
  const reached = new Set<string>();
  const reach = (start: string): void => {
    const stack = [start];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (reached.has(id)) continue;
      reached.add(id);
      stack.push(...(children.get(id) ?? []));
    }
  };
  roots.forEach(reach);
  for (const id of components) {
    if (reached.has(id)) continue;
    roots.push(id);
    reach(id);
  }
  return roots;
}
