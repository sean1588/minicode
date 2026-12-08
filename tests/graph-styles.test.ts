import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildStylesheet, KIND_COLORS } from '../src/shared/graph-styles.js';

interface StyleEntry {
  selector: string;
  style: Record<string, unknown>;
}

describe('buildStylesheet', () => {
  const styles = buildStylesheet() as StyleEntry[];

  it('returns an array of style entries', () => {
    assert.ok(Array.isArray(styles));
    assert.ok(styles.length > 0);
  });

  it('includes base node style', () => {
    const base = styles.find((s) => s.selector === 'node');
    assert.ok(base, 'base node style should exist');
    assert.equal(base.style['shape'], 'roundrectangle');
    assert.equal(base.style['label'], 'data(label)');
  });

  it('includes base edge style', () => {
    const edge = styles.find((s) => s.selector === 'edge');
    assert.ok(edge, 'base edge style should exist');
    assert.equal(edge.style['curve-style'], 'bezier');
  });

  it('includes a style for each kind color', () => {
    for (const kind of Object.keys(KIND_COLORS)) {
      const entry = styles.find((s) => s.selector === `node.${kind}`);
      assert.ok(entry, `style for node.${kind} should exist`);
      assert.equal(entry.style['border-color'], KIND_COLORS[kind]!.border);
      assert.equal(entry.style['background-color'], KIND_COLORS[kind]!.bg);
    }
  });

  it('includes hover-target style with pointer affordance cues', () => {
    const hover = styles.find((s) => s.selector === 'node.hover-target');
    assert.ok(hover, 'hover-target style should exist');
    // Increased size signals interactivity
    assert.equal(hover.style['width'], 24, 'hover-target should enlarge node width');
    assert.equal(hover.style['height'], 24, 'hover-target should enlarge node height');
    // Thicker border for visual highlight
    assert.equal(hover.style['border-width'], 3, 'hover-target should have thicker border');
    // Overlay provides subtle glow
    assert.ok(
      (hover.style['overlay-opacity'] as number) > 0,
      'hover-target should have a visible overlay',
    );
    // Higher z-index to pop above neighbors
    assert.ok(
      (hover.style['z-index'] as number) >= 20,
      'hover-target should have high z-index',
    );
  });

  it('includes highlighted style for neighborhood nodes', () => {
    const highlighted = styles.find((s) => s.selector === 'node.highlighted');
    assert.ok(highlighted, 'highlighted style should exist');
    assert.ok(
      (highlighted.style['border-width'] as number) > 1.5,
      'highlighted should increase border width',
    );
  });

  it('includes structural analysis styles for flagged graph elements', () => {
    const flaggedNode = styles.find((s) => s.selector === 'node.analysis-flagged');
    assert.ok(flaggedNode, 'analysis-flagged node style should exist');
    assert.equal(flaggedNode.style['border-style'], 'double');

    const selectedNode = styles.find((s) => s.selector === 'node.analysis-selected');
    assert.ok(selectedNode, 'analysis-selected node style should exist');
    assert.ok(
      (selectedNode.style['border-width'] as number) >= 4,
      'analysis-selected node should emphasize border width',
    );

    const selectedEdge = styles.find((s) => s.selector === 'edge.analysis-selected');
    assert.ok(selectedEdge, 'analysis-selected edge style should exist');
    assert.ok(
      (selectedEdge.style['width'] as number) >= 3,
      'analysis-selected edge should increase edge width',
    );
  });

  it('includes faded style for non-neighborhood elements', () => {
    const fadedNode = styles.find((s) => s.selector === 'node.faded');
    assert.ok(fadedNode, 'faded node style should exist');
    assert.ok(
      (fadedNode.style['opacity'] as number) < 1,
      'faded nodes should reduce opacity',
    );
    const fadedEdge = styles.find((s) => s.selector === 'edge.faded');
    assert.ok(fadedEdge, 'faded edge style should exist');
  });
});

describe('role styles', () => {
  const styles = buildStylesheet() as StyleEntry[];
  const indexOf = (selector: string) => styles.findIndex((s) => s.selector === selector);

  it('styles each React role with a distinct shape and color', () => {
    const roles = ['route', 'component', 'hook', 'context', 'store'];
    const entries = roles.map((role) => {
      const entry = styles.find((s) => s.selector === `node.role-${role}`);
      assert.ok(entry, `style for node.role-${role} should exist`);
      return entry;
    });
    assert.equal(new Set(entries.map((e) => e.style['shape'])).size, roles.length);
    assert.equal(new Set(entries.map((e) => e.style['border-color'])).size, roles.length);
  });

  it('places role styles after kind styles and before state styles', () => {
    const roleIndex = indexOf('node.role-component');
    assert.ok(roleIndex > indexOf('node.function'), 'roles override kinds');
    for (const state of ['node.pinned', 'node.highlighted', 'node.agent-pulse', 'node.hover-target']) {
      assert.ok(roleIndex < indexOf(state), `${state} overrides roles`);
    }
  });

  it('grows role nodes on hover by the same amount as plain nodes', () => {
    const plain = styles.find((s) => s.selector === 'node')!.style['width'] as number;
    const plainHover = styles.find((s) => s.selector === 'node.hover-target')!.style['width'] as number;
    for (const role of ['component', 'hook', 'context']) {
      const base = styles.find((s) => s.selector === `node.role-${role}`)!.style['width'] as number;
      const hover = styles.find((s) => s.selector === `node.role-${role}.hover-target`);
      assert.ok(hover, `hover style for ${role}`);
      assert.equal((hover.style['width'] as number) - base, plainHover - plain);
      assert.ok(indexOf(`node.role-${role}.hover-target`) > indexOf('node.hover-target'));
    }
  });

  it('styles the React edge kinds', () => {
    for (const kind of ['renders', 'uses', 'provides', 'consumes']) {
      assert.ok(styles.some((s) => s.selector === `edge.${kind}`), `edge.${kind}`);
    }
  });
});
