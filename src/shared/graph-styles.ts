// graph-styles.ts — Pure style definitions for the Cytoscape graph.
// Extracted so they can be tested without browser globals.

export interface KindColor {
  border: string;
  bg: string;
}

export interface EdgeStyle {
  lineStyle: string;
  opacity: number;
  color: string;
  width: number;
}

export const KIND_COLORS: Record<string, KindColor> = {
  function:  { border: '#7aa2f7', bg: 'rgba(122,162,247,0.15)' },
  class:     { border: '#bb9af7', bg: 'rgba(187,154,247,0.15)' },
  interface: { border: '#2ac3de', bg: 'rgba(42,195,222,0.15)' },
  type:      { border: '#e0af68', bg: 'rgba(224,175,104,0.15)' },
  variable:  { border: '#9ece6a', bg: 'rgba(158,206,106,0.15)' },
  method:    { border: '#7dcfff', bg: 'rgba(125,207,255,0.15)' },
};

export interface RoleStyle extends KindColor {
  shape: string;
  size: number;
}

/**
 * Framework roles (React's route, component, hook, context, store) override the syntactic
 * kind's look. Applied as `role-<role>` node classes so they never collide
 * with kind classes.
 */
export const ROLE_STYLES: Record<string, RoleStyle> = {
  component: { border: '#73daca', bg: 'rgba(115,218,202,0.15)', shape: 'roundrectangle', size: 24 },
  hook:      { border: '#ff79c6', bg: 'rgba(255,121,198,0.15)', shape: 'ellipse', size: 18 },
  context:   { border: '#a9b1d6', bg: 'rgba(169,177,214,0.15)', shape: 'diamond', size: 22 },
  route:     { border: '#f7768e', bg: 'rgba(247,118,142,0.15)', shape: 'round-tag', size: 24 },
  store:     { border: '#9ece6a', bg: 'rgba(158,206,106,0.15)', shape: 'barrel', size: 22 },
};

export const EDGE_STYLES: Record<string, EdgeStyle> = {
  calls:      { lineStyle: 'solid', opacity: 0.5, color: '#565f89', width: 1 },
  imports:    { lineStyle: 'dashed', opacity: 0.4, color: '#565f89', width: 1 },
  extends:    { lineStyle: 'solid', opacity: 0.7, color: '#bb9af7', width: 2 },
  implements: { lineStyle: 'dashed', opacity: 0.6, color: '#2ac3de', width: 1.5 },
  references: { lineStyle: 'dotted', opacity: 0.3, color: '#565f89', width: 1 },
  renders:    { lineStyle: 'solid', opacity: 0.7, color: '#73daca', width: 1.5 },
  uses:       { lineStyle: 'dashed', opacity: 0.55, color: '#ff79c6', width: 1 },
  provides:   { lineStyle: 'solid', opacity: 0.6, color: '#a9b1d6', width: 1.5 },
  consumes:   { lineStyle: 'dotted', opacity: 0.6, color: '#a9b1d6', width: 1.5 },
};

export function buildStylesheet(): unknown[] {
  const styles: unknown[] = [
    {
      selector: 'node',
      style: {
        'label': 'data(label)',
        'font-size': 11,
        'color': '#c0caf5',
        'text-valign': 'bottom',
        'text-halign': 'center',
        'text-margin-y': 5,
        'width': 20,
        'height': 20,
        'shape': 'roundrectangle',
        'border-width': 1.5,
        'border-color': '#565f89',
        'background-color': 'rgba(34,35,54,0.8)',
        'font-family': "'JetBrains Mono', monospace",
        'text-wrap': 'none',
      },
    },
    {
      selector: 'edge',
      style: {
        'width': 1,
        'line-color': '#565f89',
        'target-arrow-color': '#565f89',
        'target-arrow-shape': 'triangle',
        'arrow-scale': 0.6,
        'curve-style': 'bezier',
        'opacity': 0.4,
      },
    },
  ];

  for (const [kind, colors] of Object.entries(KIND_COLORS)) {
    styles.push({
      selector: `node.${kind}`,
      style: {
        'color': colors.border,
        'border-color': colors.border,
        'background-color': colors.bg,
      },
    });
  }

  for (const [role, r] of Object.entries(ROLE_STYLES)) {
    styles.push({
      selector: `node.role-${role}`,
      style: {
        'color': r.border,
        'border-color': r.border,
        'background-color': r.bg,
        'shape': r.shape,
        'width': r.size,
        'height': r.size,
      },
    });
  }

  for (const [kind, s] of Object.entries(EDGE_STYLES)) {
    styles.push({
      selector: `edge.${kind}`,
      style: {
        'line-style': s.lineStyle,
        'line-color': s.color,
        'target-arrow-color': s.color,
        'opacity': s.opacity,
        'width': s.width,
      },
    });
  }

  // Directives: client components get a dashed border, server actions a double one.
  styles.push({ selector: 'node.directive-client', style: { 'border-style': 'dashed' } });
  styles.push({ selector: 'node.directive-server', style: { 'border-style': 'double', 'border-width': 3 } });

  styles.push({ selector: 'node.pinned', style: { 'border-color': '#e0af68', 'border-width': 3 } });
  styles.push({ selector: 'node.faded', style: { 'opacity': 0.15 } });
  styles.push({ selector: 'edge.faded', style: { 'opacity': 0.05 } });
  styles.push({ selector: 'node.highlighted', style: { 'border-width': 2.5, 'z-index': 10 } });
  styles.push({ selector: 'edge.highlighted', style: { 'opacity': 0.9, 'width': 2, 'z-index': 10 } });
  styles.push({
    selector: 'node.analysis-flagged',
    style: {
      'border-style': 'double',
      'border-width': 3,
      'overlay-color': '#7dcfff',
      'overlay-opacity': 0.05,
    },
  });
  styles.push({
    selector: 'node.analysis-selected',
    style: {
      'border-color': '#f7768e',
      'border-width': 4,
      'background-color': 'rgba(247,118,142,0.18)',
      'z-index': 30,
    },
  });
  styles.push({
    selector: 'edge.analysis-flagged',
    style: {
      'opacity': 0.55,
      'width': 1.75,
    },
  });
  styles.push({
    selector: 'edge.analysis-selected',
    style: {
      'line-color': '#f7768e',
      'target-arrow-color': '#f7768e',
      'opacity': 0.95,
      'width': 3,
      'z-index': 30,
    },
  });
  styles.push({ selector: 'node.agent-pulse', style: { 'border-color': '#ff9e64', 'border-width': 4, 'background-color': 'rgba(255,158,100,0.25)' } });
  styles.push({ selector: 'node.search-match', style: { 'border-color': '#e0af68', 'border-width': 2.5 } });
  styles.push({ selector: 'node.expanded', style: { 'border-width': 2.5 } });
  styles.push({ selector: 'node.hover-target', style: { 'border-width': 3, 'width': 24, 'height': 24, 'overlay-color': '#c0caf5', 'overlay-opacity': 0.08, 'z-index': 20 } });
  // Hover grows role nodes by the same 4px as plain ones (20 → 24) rather
  // than snapping them all to 24.
  for (const [role, r] of Object.entries(ROLE_STYLES)) {
    styles.push({
      selector: `node.role-${role}.hover-target`,
      style: { 'width': r.size + 4, 'height': r.size + 4 },
    });
  }

  return styles;
}
