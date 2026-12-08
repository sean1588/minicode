import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  countReactRoles,
  filterNodesByRole,
  findRootComponents,
  hasReactStructure,
  hiddenByFilter,
  joinWords,
  resolveHookChips,
  roleFilterLabels,
  selectEdgesWithin,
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

/** What each symbol renders, from `edges`. */
function rendersOf(list: readonly Edge[]): (id: string) => string[] {
  return (id) => list.filter((e) => e.kind === "renders" && e.source === id).map((e) => e.target);
}

describe("react graph helpers", () => {
  it("finds root components, largest trees first", () => {
    const components = ["App", "Layout", "Header", "Orphan"];
    assert.deepEqual(findRootComponents(components, rendersOf(edges)), ["App", "Orphan"]);
  });

  it("ignores self-renders and gives every render cycle a root", () => {
    const roots = findRootComponents(["Tree", "A", "B"], rendersOf([
      { source: "Tree", target: "Tree", kind: "renders" },
      { source: "A", target: "B", kind: "renders" },
      { source: "B", target: "A", kind: "renders" },
    ]));
    assert.deepEqual(roots, ["Tree", "A"]);
  });

  it("counts any React role as React structure, and nothing else", () => {
    assert.equal(hasReactStructure([{ role: "hook" }, {}]), true, "a hooks-only library");
    assert.equal(hasReactStructure([{ role: "route" }, {}]), true, "routes count too");
    assert.equal(hasReactStructure([{ role: "migration" }, {}]), false, "another framework's role");
    assert.equal(hasReactStructure([{}]), false);
  });

  it("shows every symbol and edge while no role is selected", () => {
    const all = filterNodesByRole(nodes, new Set());
    assert.equal(all.size, nodes.size, "plain symbols included");
    assert.equal(selectEdgesWithin(edges, all).length, edges.length);
  });

  it("filters to the selected roles, with every edge kind between them", () => {
    const filtered = filterNodesByRole(nodes, new Set(["component", "hook"]));
    assert.deepEqual([...filtered.keys()], ["App", "Layout", "Header", "Orphan", "useAuth", "useUnused"]);
    assert.deepEqual(
      selectEdgesWithin(edges, filtered).map((e) => `${e.source}-${e.kind}->${e.target}`),
      ["App-renders->Layout", "Layout-renders->Header", "Header-uses->useAuth"],
      "edges to plain functions and filtered-out contexts dropped",
    );
  });

  it("turns the filter off only for symbols it hides", () => {
    const view = filterNodesByRole(nodes, new Set(["component"]));
    assert.equal(hiddenByFilter(["App"], view, nodes), false, "shown: keep the filter");
    assert.equal(hiddenByFilter(["App", "formatDate"], view, nodes), true, "a plain function");
    assert.equal(hiddenByFilter(["useAuth"], view, nodes), true, "a role not selected");
    assert.equal(hiddenByFilter(["missing"], view, nodes), false, "unknown: keep the filter");
  });

  it("counts React symbols per role", () => {
    assert.deepEqual(
      Object.fromEntries(countReactRoles(nodes.values())),
      { component: 4, hook: 2, context: 1 },
    );
  });

  it("names the selected roles in toolbar order, as a prose list", () => {
    assert.deepEqual(roleFilterLabels(new Set(["store", "component", "route"])), ["routes", "components", "stores"]);
    assert.equal(joinWords([], "and"), "");
    assert.equal(joinWords(["hooks"], "and"), "hooks");
    assert.equal(joinWords(["routes", "hooks"], "and"), "routes and hooks");
    assert.equal(joinWords(["components", "stores", "files"], "or"), "components, stores or files");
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
});
