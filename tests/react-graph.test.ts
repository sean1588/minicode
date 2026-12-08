import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildReactSeedSelection,
  computeHierarchyLayout,
  countReactRoles,
  defaultMaxPerRow,
  findNeighborsWithRoles,
  findReactRootComponents,
  hasReactStructure,
  needsFullView,
  resolveHookChips,
  rolesHiddenByFilter,
  selectReactEdges,
  selectReactNodes,
  toggleReactRole,
} from "../src/shared/react-graph.js";

interface Edge { source: string; target: string; kind: string }

const nodes = new Map<string, { role?: string }>([
  ["App", { role: "component" }],
  ["Layout", { role: "component" }],
  ["Header", { role: "component" }],
  ["Orphan", { role: "component" }],
  ["useAuth", { role: "hook" }],
  ["useUnused", { role: "hook" }],
  ["AuthContext", { role: "context" }],
  ["formatDate", {}],
]);

const edges: Edge[] = [
  { source: "App", target: "Layout", kind: "renders" },
  { source: "Layout", target: "Header", kind: "renders" },
  { source: "Header", target: "useAuth", kind: "uses" },
  { source: "useAuth", target: "AuthContext", kind: "consumes" },
  { source: "App", target: "AuthContext", kind: "provides" },
  { source: "Header", target: "formatDate", kind: "calls" },
  { source: "Layout", target: "formatDate", kind: "renders" },
];

describe("react graph helpers", () => {
  it("finds root components, largest trees first", () => {
    assert.deepEqual(findReactRootComponents(nodes, edges), ["App", "Orphan"]);
  });

  it("ignores renders from non-components when finding roots", () => {
    const withHelper = new Map([...nodes, ["renderRow", {}]]);
    const helperEdges = [...edges, { source: "renderRow", target: "Orphan", kind: "renders" }];
    assert.deepEqual(findReactRootComponents(withHelper, helperEdges), ["App", "Orphan"]);
  });

  it("ignores self-renders and gives every render cycle a root", () => {
    const cyclic = new Map([["Tree", { role: "component" }], ["A", { role: "component" }], ["B", { role: "component" }]]);
    const roots = findReactRootComponents(cyclic, [
      { source: "Tree", target: "Tree", kind: "renders" },
      { source: "A", target: "B", kind: "renders" },
      { source: "B", target: "A", kind: "renders" },
    ]);
    assert.deepEqual(roots, ["Tree", "A"]);
  });

  it("counts any React role as React structure, and nothing else", () => {
    assert.equal(hasReactStructure([{ role: "hook" }, {}]), true, "a hooks-only library");
    assert.equal(hasReactStructure([{ role: "route" }, {}]), true, "routes count too");
    assert.equal(hasReactStructure([{ role: "migration" }, {}]), false, "another framework's role");
    assert.equal(hasReactStructure([{}]), false);
  });

  it("switches to the full view only for symbols the view leaves out", () => {
    const view = new Map([["App", {}]]);
    const all = new Map([["App", {}], ["formatDate", {}]]);
    assert.equal(needsFullView(["App"], view, all), false, "in view: stay");
    assert.equal(needsFullView(["App", "formatDate"], view, all), true, "only in the full graph: switch");
    assert.equal(needsFullView(["missing"], view, all), false, "unknown: stay");
  });

  it("selects React nodes and only the React edges between them", () => {
    const reactNodes = selectReactNodes(nodes);
    assert.ok(!reactNodes.has("formatDate"));
    assert.equal(reactNodes.size, 7);
    const selected = selectReactEdges(edges, reactNodes);
    assert.ok(!selected.some((e) => e.target === "formatDate"), "renders edge to a plain function dropped");
    assert.equal(selected.length, 5);
  });

  it("lets a route table no component renders head the hierarchy", () => {
    const routed = new Map<string, { role?: string }>([
      ["/", { role: "route" }],
      ["/users", { role: "route" }],
      ["Home", { role: "component" }],
      ["Users", { role: "component" }],
      ["useCart", { role: "store" }],
    ]);
    const routeEdges: Edge[] = [
      { source: "/", target: "Home", kind: "renders" },
      { source: "/", target: "/users", kind: "renders" },
      { source: "/users", target: "Users", kind: "renders" },
      { source: "Users", target: "useCart", kind: "consumes" },
    ];
    assert.deepEqual(findReactRootComponents(routed, routeEdges), ["/"]);
    const seeded = buildReactSeedSelection({ nodes: routed, edges: routeEdges, maxNodes: 10 });
    assert.equal(seeded.nodeIds[0], "/");
    assert.ok(seeded.nodeIds.includes("useCart"), "stores come along with their readers");
  });

  it("filters React nodes, and the edges between them, by role", () => {
    const componentsOnly = selectReactNodes(nodes, new Set(["component"]));
    assert.deepEqual([...componentsOnly.keys()], ["App", "Layout", "Header", "Orphan"]);
    const selected = selectReactEdges(edges, componentsOnly);
    assert.ok(selected.every((e) => e.kind === "renders"), "uses and consumes edges go with their hooks");
  });

  it("counts React symbols per role", () => {
    assert.deepEqual(
      Object.fromEntries(countReactRoles(nodes.values())),
      { component: 4, hook: 2, context: 1 },
    );
  });

  it("toggles roles but never hides the last one the project has", () => {
    const available = new Set(["component", "hook"]);
    const active = new Set(["component", "hook", "context"]);
    assert.equal(toggleReactRole(active, "hook", available), true);
    assert.deepEqual([...active], ["component", "context"]);
    assert.equal(toggleReactRole(active, "component", available), false, "context alone would show nothing");
    assert.ok(active.has("component"));
    assert.equal(toggleReactRole(active, "hook", available), true, "turning one back on always works");
    assert.ok(active.has("hook"));
  });

  it("names the filtered-out roles of symbols being navigated to", () => {
    const active = new Set(["component"]);
    assert.deepEqual(rolesHiddenByFilter(["App", "useAuth", "useUnused", "formatDate"], nodes, active), ["hook"]);
    assert.deepEqual(rolesHiddenByFilter(["App"], nodes, active), []);
  });

  it("finds the hidden role's symbols linked to what is on the canvas", () => {
    const hooks = new Set(["hook"]);
    assert.deepEqual(findNeighborsWithRoles(["Header"], edges, nodes, hooks), ["useAuth"]);
    assert.deepEqual(findNeighborsWithRoles(["Header", "useAuth"], edges, nodes, hooks), [], "already shown");
    assert.deepEqual(findNeighborsWithRoles(["App"], edges, nodes, hooks), [], "not linked");
  });

  it("leaves stores called like hooks out of the hook chips", () => {
    const chips = resolveHookChips("Cart", ["useState", "useCartStore"], [
      { source: "Cart", target: "useCartStore", kind: "consumes" },
    ], new Map([["useCartStore", { symbolName: "useCartStore", role: "store" }]]));
    assert.deepEqual(chips, [{ name: "useState" }]);
  });

  it("links hook chips to the hook each name resolved to", () => {
    const hookNodes = new Map([
      ["useAuth#function@src/a.ts:1", { symbolName: "useAuth", role: "hook" }],
      ["useAuth#function@src/b.ts:1", { symbolName: "useAuth", role: "hook" }],
    ]);
    const chips = resolveHookChips("Header", ["useState", "useAuth"], [
      { source: "Header", target: "useAuth#function@src/b.ts:1", kind: "uses" },
      { source: "Other", target: "useAuth#function@src/a.ts:1", kind: "uses" },
      { source: "Header", target: "useState", kind: "calls" },
    ], hookNodes);
    assert.deepEqual(chips, [
      { name: "useState" },
      { name: "useAuth", target: "useAuth#function@src/b.ts:1" },
    ]);
  });

  it("seeds the whole hierarchy and isolated React symbols, never plain symbols", () => {
    const selection = buildReactSeedSelection({ nodes, edges, maxNodes: 100 });
    assert.deepEqual(selection.rootIds, ["App", "Orphan"]);
    assert.equal(selection.truncated, false);
    assert.deepEqual(
      [...selection.nodeIds].sort(),
      ["App", "AuthContext", "Header", "Layout", "Orphan", "useAuth", "useUnused"],
    );
    assert.ok(!selection.edges.some((e) => e.target === "formatDate" || e.kind === "calls"));
    assert.equal(selection.edges.length, 5);
  });

  it("caps the seed breadth-first from the roots", () => {
    const selection = buildReactSeedSelection({ nodes, edges, maxNodes: 3 });
    assert.equal(selection.truncated, true);
    assert.deepEqual(selection.nodeIds, ["App", "Orphan", "Layout"]);
    assert.deepEqual(
      selection.edges.map((e) => `${e.source}->${e.target}`),
      ["App->Layout"],
    );
  });
});

describe("computeHierarchyLayout", () => {
  const layoutEdges: Edge[] = [
    { source: "App", target: "Header", kind: "renders" },
    { source: "App", target: "Page", kind: "renders" },
    { source: "Page", target: "Card", kind: "renders" },
    // Avatar is rendered at two depths; it must sit below its deepest parent.
    { source: "Header", target: "Avatar", kind: "renders" },
    { source: "Card", target: "Avatar", kind: "renders" },
    { source: "Card", target: "useThing", kind: "uses" },
  ];
  const ids = ["App", "Header", "Page", "Card", "Avatar", "useThing"];

  it("points every edge strictly downward", () => {
    const positions = computeHierarchyLayout(ids, layoutEdges);
    for (const edge of layoutEdges) {
      assert.ok(
        positions.get(edge.source)!.y < positions.get(edge.target)!.y,
        `${edge.source} should be above ${edge.target}`,
      );
    }
    assert.equal(positions.get("App")!.y, 0);
  });

  it("centres each layer and keeps nodes in a layer apart", () => {
    const positions = computeHierarchyLayout(ids, layoutEdges, { x: 100, y: 50 });
    assert.equal(positions.get("Header")!.x + positions.get("Page")!.x, 0);
    assert.equal(Math.abs(positions.get("Header")!.x - positions.get("Page")!.x), 100);
  });

  it("orders a layer by the position of its parents", () => {
    const positions = computeHierarchyLayout(["App", "Left", "Right", "UnderRight", "UnderLeft"], [
      { source: "App", target: "Left", kind: "renders" },
      { source: "App", target: "Right", kind: "renders" },
      { source: "Right", target: "UnderRight", kind: "renders" },
      { source: "Left", target: "UnderLeft", kind: "renders" },
    ]);
    assert.ok(positions.get("Left")!.x < positions.get("Right")!.x);
    assert.ok(positions.get("UnderLeft")!.x < positions.get("UnderRight")!.x, "no crossing");
  });

  it("survives cycles and ignores edges to nodes outside the view", () => {
    const positions = computeHierarchyLayout(["A", "B"], [
      { source: "A", target: "B", kind: "renders" },
      { source: "B", target: "A", kind: "renders" },
      { source: "B", target: "Hidden", kind: "renders" },
      { source: "A", target: "A", kind: "renders" },
    ]);
    assert.equal(positions.size, 2);
    assert.ok(positions.get("A")!.y < positions.get("B")!.y);
  });

  it("wraps a wide layer onto rows and keeps the next layer below all of them", () => {
    const kids = Array.from({ length: 10 }, (_, i) => `Kid${i}`);
    const edges: Edge[] = [
      ...kids.map((kid) => ({ source: "App", target: kid, kind: "renders" })),
      { source: "Kid9", target: "Leaf", kind: "renders" },
    ];
    const positions = computeHierarchyLayout(["App", ...kids, "Leaf"], edges, { x: 100, y: 100 }, 4);

    const rows = new Map<number, string[]>();
    for (const kid of kids) {
      const { y } = positions.get(kid)!;
      rows.set(y, [...(rows.get(y) ?? []), kid]);
    }
    assert.deepEqual([...rows.values()].map((row) => row.length), [4, 3, 3]);
    const firstColumnX = new Set(["Kid0", "Kid1", "Kid2"].map((kid) => positions.get(kid)!.x));
    assert.equal(firstColumnX.size, 1, "siblings fill a column before moving right");
    const kidYs = kids.map((kid) => positions.get(kid)!.y);
    assert.ok(Math.min(...kidYs) > positions.get("App")!.y);
    assert.ok(positions.get("Leaf")!.y > Math.max(...kidYs), "next layer clears the wrapped rows");
    const xs = kids.map((kid) => positions.get(kid)!.x);
    assert.ok(Math.max(...xs) - Math.min(...xs) <= 300, "no row wider than maxPerRow");
  });

  it("only wraps by default once a graph is large", () => {
    assert.equal(defaultMaxPerRow(10), 8);
    assert.equal(defaultMaxPerRow(150), 18);
    const kids = Array.from({ length: 8 }, (_, i) => `Kid${i}`);
    const positions = computeHierarchyLayout(
      ["App", ...kids],
      kids.map((kid) => ({ source: "App", target: kid, kind: "renders" })),
    );
    assert.equal(new Set(kids.map((kid) => positions.get(kid)!.y)).size, 1);
  });
});
