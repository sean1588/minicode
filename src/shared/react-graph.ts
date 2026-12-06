// react-graph.ts — Pure helpers for the graph view's React mode: which edges
// and nodes it shows, and how it seeds the initial component tree.
// Kept free of browser globals so it can be unit tested.

import type { GraphSelectionEdgeLike } from './graph-selection.js';

export const REACT_EDGE_KINDS: ReadonlySet<string> = new Set([
  'renders',
  'uses',
  'provides',
  'consumes',
]);

export interface ReactGraphNodeLike {
  role?: string | undefined;
}

export function isReactGraphNode(node: ReactGraphNodeLike | undefined): boolean {
  return Boolean(node?.role);
}

/**
 * Whether a project has React structure worth a dedicated view or tool: a
 * component or a context. Hooks alone don't count, since any `useX` function
 * gets the hook role (e.g. Vue composables) without React being involved.
 */
export function hasReactStructure(nodes: Iterable<ReactGraphNodeLike>): boolean {
  for (const node of nodes) {
    if (node.role === 'component' || node.role === 'context') return true;
  }
  return false;
}

export function filterReactEdges<T extends GraphSelectionEdgeLike>(edges: readonly T[]): T[] {
  return edges.filter((edge) => REACT_EDGE_KINDS.has(edge.kind));
}

/** The nodes React mode shows: those with a role. */
export function selectReactNodes<N extends ReactGraphNodeLike>(
  nodes: ReadonlyMap<string, N>,
): Map<string, N> {
  return new Map([...nodes].filter(([, node]) => isReactGraphNode(node)));
}

/**
 * The edges React mode shows: React edge kinds whose two ends are React
 * nodes (so a lowercase `renderRow` helper's renders edge is left out).
 */
export function selectReactEdges<T extends GraphSelectionEdgeLike>(
  edges: readonly T[],
  nodes: ReadonlyMap<string, ReactGraphNodeLike>,
): T[] {
  return filterReactEdges(edges).filter(
    (edge) => isReactGraphNode(nodes.get(edge.source)) && isReactGraphNode(nodes.get(edge.target)),
  );
}

export interface HookChip {
  /** Hook name as called, e.g. `useAuth` or `useState`. */
  name: string;
  /** Graph node id of the project hook it resolved to, if any. */
  target?: string;
}

/**
 * Chips for the hooks a symbol uses. A name links to the hook node the
 * indexer resolved it to (the symbol's `uses` edge), so a project with two
 * `useAuth` hooks links to the one actually called; React's own hooks and
 * other unresolved names stay plain.
 */
export function resolveHookChips<T extends GraphSelectionEdgeLike>(
  nodeId: string,
  uses: readonly string[],
  edges: readonly T[],
): HookChip[] {
  const targets = new Map<string, string>();
  for (const edge of edges) {
    if (edge.source !== nodeId || edge.kind !== 'uses') continue;
    // Disambiguated ids look like `useAuth#function@src/a.ts:3`.
    const name = edge.target.split('#')[0] ?? edge.target;
    if (!targets.has(name)) targets.set(name, edge.target);
  }
  return uses.map((name) => {
    const target = targets.get(name);
    return target ? { name, target } : { name };
  });
}

/**
 * Components that no other component renders: the tops of the component
 * hierarchy. Renders from non-components (e.g. a `renderRow` helper) don't
 * count. Sorted by how many components they render (largest trees first),
 * then by id for stable output.
 */
export function findReactRootComponents<T extends GraphSelectionEdgeLike>(
  nodes: ReadonlyMap<string, ReactGraphNodeLike>,
  edges: readonly T[],
): string[] {
  const rendered = new Set<string>();
  const childCounts = new Map<string, number>();
  for (const edge of edges) {
    if (edge.kind !== 'renders' || nodes.get(edge.source)?.role !== 'component') continue;
    rendered.add(edge.target);
    childCounts.set(edge.source, (childCounts.get(edge.source) ?? 0) + 1);
  }
  const roots: string[] = [];
  for (const [id, node] of nodes) {
    if (node.role === 'component' && !rendered.has(id)) roots.push(id);
  }
  return roots.sort((a, b) =>
    (childCounts.get(b) ?? 0) - (childCounts.get(a) ?? 0) || a.localeCompare(b),
  );
}

export interface ReactSeedSelection<T> {
  nodeIds: string[];
  edges: T[];
  rootIds: string[];
  /** True when the project has more React symbols than `maxNodes`. */
  truncated: boolean;
}

/**
 * Initial content for React mode: the component hierarchy walked down from
 * root components (breadth-first, so the top levels survive the cap), with
 * the hooks and contexts each visited component touches. Isolated React
 * symbols (e.g. an unused hook) are added last if room remains.
 */
export function buildReactSeedSelection<T extends GraphSelectionEdgeLike>({
  nodes,
  edges,
  maxNodes,
}: {
  nodes: ReadonlyMap<string, ReactGraphNodeLike>;
  edges: readonly T[];
  maxNodes: number;
}): ReactSeedSelection<T> {
  const reactEdges = selectReactEdges(edges, nodes);
  const outgoing = new Map<string, T[]>();
  for (const edge of reactEdges) {
    const list = outgoing.get(edge.source);
    if (list) list.push(edge); else outgoing.set(edge.source, [edge]);
  }

  const rootIds = findReactRootComponents(nodes, reactEdges);
  const selected = new Set<string>();
  const queue: string[] = [];
  let truncated = false;

  const select = (id: string): boolean => {
    if (selected.has(id)) return true;
    if (selected.size >= maxNodes) {
      truncated = true;
      return false;
    }
    selected.add(id);
    queue.push(id);
    return true;
  };

  for (const root of rootIds) select(root);
  for (let i = 0; i < queue.length; i += 1) {
    const id = queue[i]!;
    for (const edge of outgoing.get(id) ?? []) {
      select(edge.target);
    }
  }
  // React symbols unreachable from a root: cycles, unused hooks, contexts
  // nobody provides. Add them so the view isn't silently incomplete.
  for (const [id, node] of nodes) {
    if (isReactGraphNode(node)) select(id);
  }

  return {
    nodeIds: [...selected],
    edges: reactEdges.filter((edge) => selected.has(edge.source) && selected.has(edge.target)),
    rootIds: rootIds.filter((id) => selected.has(id)),
    truncated,
  };
}

/** Rows of one wrapped layer sit this fraction of a layer apart. */
const WRAPPED_ROW_GAP = 0.6;

/**
 * Widest a layer gets before wrapping: about the square root of twice the
 * node count, so a large graph comes out roughly twice as wide as it is
 * tall, like the canvas. Small graphs never wrap below 8 per row.
 */
export function defaultMaxPerRow(nodeCount: number): number {
  return Math.max(8, Math.ceil(Math.sqrt(nodeCount * 2)));
}

export interface HierarchyPosition {
  x: number;
  y: number;
}

/**
 * Top-down layered layout for the React view. Each node's layer is its
 * longest path from a root, so every edge points strictly downward (a
 * component rendered at several depths sits below its deepest parent, and
 * hooks/contexts settle below everything that uses them). Edges that close a
 * cycle are ignored for layering. Within a layer, nodes are ordered by the
 * mean position of their parents (barycenter heuristic) to reduce crossings.
 *
 * A layer wider than `maxPerRow` wraps onto several tightly spaced rows, so a
 * component that renders dozens of children doesn't stretch the graph into a
 * strip too wide to read once it is zoomed to fit. Wrapped layers fill
 * column by column, so siblings stay in a narrow band under their parent
 * instead of spreading across every row.
 */
export function computeHierarchyLayout<T extends GraphSelectionEdgeLike>(
  nodeIds: readonly string[],
  edges: readonly T[],
  spacing: { x: number; y: number } = { x: 150, y: 110 },
  maxPerRow: number = defaultMaxPerRow(nodeIds.length),
): Map<string, HierarchyPosition> {
  const ids = new Set(nodeIds);
  const children = new Map<string, string[]>();
  const parents = new Map<string, string[]>();
  for (const id of nodeIds) {
    children.set(id, []);
    parents.set(id, []);
  }
  for (const edge of edges) {
    if (edge.source === edge.target || !ids.has(edge.source) || !ids.has(edge.target)) continue;
    children.get(edge.source)!.push(edge.target);
    parents.get(edge.target)!.push(edge.source);
  }

  // Drop back edges (found by DFS from parentless nodes first) to get a DAG.
  const state = new Map<string, 'visiting' | 'done'>();
  const dagChildren = new Map<string, string[]>(nodeIds.map((id) => [id, []]));
  const dfs = (id: string): void => {
    state.set(id, 'visiting');
    for (const child of children.get(id)!) {
      const childState = state.get(child);
      if (childState === 'visiting') continue; // back edge: closes a cycle
      dagChildren.get(id)!.push(child);
      if (!childState) dfs(child);
    }
    state.set(id, 'done');
  };
  const starts = [
    ...nodeIds.filter((id) => parents.get(id)!.length === 0),
    ...nodeIds,
  ];
  for (const id of starts) {
    if (!state.has(id)) dfs(id);
  }

  // Longest-path layering over the DAG (memoized: layer = 1 + max parent layer).
  const dagParents = new Map<string, string[]>(nodeIds.map((id) => [id, []]));
  for (const [id, kids] of dagChildren) {
    for (const kid of kids) dagParents.get(kid)!.push(id);
  }
  const layerOf = new Map<string, number>();
  const computeLayer = (id: string): number => {
    const known = layerOf.get(id);
    if (known !== undefined) return known;
    let layer = 0;
    for (const parent of dagParents.get(id)!) {
      layer = Math.max(layer, computeLayer(parent) + 1);
    }
    layerOf.set(id, layer);
    return layer;
  };
  const layers: string[][] = [];
  for (const id of nodeIds) {
    const layer = computeLayer(id);
    (layers[layer] ??= []).push(id);
  }

  // Order each layer by parents' mean x, then assign centered coordinates,
  // wrapping wide layers onto extra rows.
  const perRow = Math.max(1, Math.floor(maxPerRow));
  const wrappedRowGap = spacing.y * WRAPPED_ROW_GAP;
  const positions = new Map<string, HierarchyPosition>();
  let layerY = 0;
  layers.forEach((layer, depth) => {
    const sorted = depth === 0
      ? layer
      : [...layer].sort((a, b) => barycenter(a) - barycenter(b));
    const rowCount = Math.ceil(sorted.length / perRow);
    const columnCount = Math.ceil(sorted.length / rowCount);
    sorted.forEach((id, i) => {
      positions.set(id, {
        x: (Math.floor(i / rowCount) - (columnCount - 1) / 2) * spacing.x,
        y: layerY + (i % rowCount) * wrappedRowGap,
      });
    });
    layerY += (rowCount - 1) * wrappedRowGap + spacing.y;
  });
  return positions;

  function barycenter(id: string): number {
    const placed = dagParents.get(id)!.map((p) => positions.get(p)?.x).filter((x): x is number => x !== undefined);
    if (placed.length === 0) return Number.POSITIVE_INFINITY;
    return placed.reduce((sum, x) => sum + x, 0) / placed.length;
  }
}
