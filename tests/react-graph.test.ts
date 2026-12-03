import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ROLE_STYLES, buildStylesheet } from '../src/shared/graph-styles.js';
import {
  buildReactSeedSelection,
  computeHierarchyLayout,
  filterReactEdges,
  findReactRootComponents,
  isReactGraphNode,
} from '../src/shared/react-graph.js';

interface Edge { source: string; target: string; kind: string }

const nodes = new Map<string, { role?: string }>([
  ['App', { role: 'component' }],
  ['Layout', { role: 'component' }],
  ['Header', { role: 'component' }],
  ['Orphan', { role: 'component' }],
  ['useAuth', { role: 'hook' }],
  ['useUnused', { role: 'hook' }],
  ['AuthContext', { role: 'context' }],
  ['formatDate', {}],
]);

const edges: Edge[] = [
  { source: 'App', target: 'Layout', kind: 'renders' },
  { source: 'Layout', target: 'Header', kind: 'renders' },
  { source: 'Header', target: 'useAuth', kind: 'uses_hook' },
  { source: 'useAuth', target: 'AuthContext', kind: 'consumes' },
  { source: 'App', target: 'AuthContext', kind: 'provides' },
  { source: 'Header', target: 'formatDate', kind: 'calls' },
  { source: 'Layout', target: 'formatDate', kind: 'renders' },
];

describe('react graph helpers', () => {
  it('recognises React nodes by role', () => {
    assert.equal(isReactGraphNode({ role: 'hook' }), true);
    assert.equal(isReactGraphNode({}), false);
    assert.equal(isReactGraphNode(undefined), false);
  });

  it('keeps only React edge kinds', () => {
    assert.deepEqual(
      filterReactEdges(edges).map((e) => e.kind),
      ['renders', 'renders', 'uses_hook', 'consumes', 'provides', 'renders'],
    );
  });

  it('finds root components, largest trees first', () => {
    assert.deepEqual(findReactRootComponents(nodes, edges), ['App', 'Orphan']);
  });

  it('seeds the whole hierarchy and isolated React symbols, never plain symbols', () => {
    const selection = buildReactSeedSelection({ nodes, edges, maxNodes: 100 });
    assert.deepEqual(selection.rootIds, ['App', 'Orphan']);
    assert.equal(selection.truncated, false);
    assert.deepEqual(
      [...selection.nodeIds].sort(),
      ['App', 'AuthContext', 'Header', 'Layout', 'Orphan', 'useAuth', 'useUnused'],
    );
    assert.ok(!selection.edges.some((e) => e.target === 'formatDate' || e.kind === 'calls'));
    assert.equal(selection.edges.length, 5);
  });

  it('caps the seed breadth-first from the roots', () => {
    const selection = buildReactSeedSelection({ nodes, edges, maxNodes: 3 });
    assert.equal(selection.truncated, true);
    assert.deepEqual(selection.nodeIds, ['App', 'Orphan', 'Layout']);
    assert.deepEqual(
      selection.edges.map((e) => `${e.source}->${e.target}`),
      ['App->Layout'],
    );
  });
});

describe('computeHierarchyLayout', () => {
  const layoutEdges: Edge[] = [
    { source: 'App', target: 'Header', kind: 'renders' },
    { source: 'App', target: 'Page', kind: 'renders' },
    { source: 'Page', target: 'Card', kind: 'renders' },
    // Avatar is rendered at two depths; it must sit below its deepest parent.
    { source: 'Header', target: 'Avatar', kind: 'renders' },
    { source: 'Card', target: 'Avatar', kind: 'renders' },
    { source: 'Card', target: 'useThing', kind: 'uses_hook' },
  ];
  const ids = ['App', 'Header', 'Page', 'Card', 'Avatar', 'useThing'];

  it('points every edge strictly downward', () => {
    const positions = computeHierarchyLayout(ids, layoutEdges);
    for (const edge of layoutEdges) {
      assert.ok(
        positions.get(edge.source)!.y < positions.get(edge.target)!.y,
        `${edge.source} should be above ${edge.target}`,
      );
    }
    assert.equal(positions.get('App')!.y, 0);
    assert.equal(positions.get('Avatar')!.y, positions.get('useThing')!.y);
  });

  it('centres each layer and keeps nodes in a layer apart', () => {
    const positions = computeHierarchyLayout(ids, layoutEdges, { x: 100, y: 50 });
    assert.equal(positions.get('Header')!.x + positions.get('Page')!.x, 0);
    assert.equal(Math.abs(positions.get('Header')!.x - positions.get('Page')!.x), 100);
  });

  it('survives cycles and ignores edges to nodes outside the view', () => {
    const positions = computeHierarchyLayout(['A', 'B'], [
      { source: 'A', target: 'B', kind: 'renders' },
      { source: 'B', target: 'A', kind: 'renders' },
      { source: 'B', target: 'Hidden', kind: 'renders' },
      { source: 'A', target: 'A', kind: 'renders' },
    ]);
    assert.equal(positions.size, 2);
    assert.ok(positions.get('A')!.y < positions.get('B')!.y);
  });
});

describe('react graph styles', () => {
  const styles = buildStylesheet() as Array<{ selector: string; style: Record<string, unknown> }>;

  it('styles each React role with its own shape and color', () => {
    for (const [role, roleStyle] of Object.entries(ROLE_STYLES)) {
      const entry = styles.find((s) => s.selector === `node.role-${role}`);
      assert.ok(entry, `style for node.role-${role} should exist`);
      assert.equal(entry.style['shape'], roleStyle.shape);
      assert.equal(entry.style['border-color'], roleStyle.border);
    }
  });

  it('places role styles after kind styles so roles win', () => {
    const kindIndex = styles.findIndex((s) => s.selector === 'node.function');
    const roleIndex = styles.findIndex((s) => s.selector === 'node.role-component');
    assert.ok(roleIndex > kindIndex);
  });

  it('styles the React edge kinds', () => {
    for (const kind of ['renders', 'uses_hook', 'provides', 'consumes']) {
      assert.ok(styles.some((s) => s.selector === `edge.${kind}`), `edge.${kind}`);
    }
  });
});
