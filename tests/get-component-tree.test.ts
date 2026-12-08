import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { buildProjectIndex } from "../src/indexer/project-index.js";
import { createGetComponentTreeTool } from "../src/tools/get-component-tree.js";
import { hasReactStructure } from "../src/shared/react-graph.js";
import { createToolRegistry, getStructuralToolNames } from "../src/tools/registry.js";
import { REACT_FIXTURE_ROOT, createTestAgentConfig, writeTempProject } from "./test-utils.js";

async function toolFor(root: string) {
  const index = await buildProjectIndex(root);
  return createGetComponentTreeTool(index);
}

test("overview lists root components with counts", async () => {
  const tool = await toolFor(REACT_FIXTURE_ROOT);
  const overview = await tool.execute({});
  assert.match(overview, /^# React overview: \d+ components, \d+ hooks, \d+ contexts/);
  assert.match(overview, /- App \(src\/App\.tsx:\d+\) — renders 3/);
  assert.ok(!/- Layout /.test(overview), "rendered components are not roots");
});

test("component trees show children, hooks and contexts down to the depth", async () => {
  const tool = await toolFor(REACT_FIXTURE_ROOT);

  const tree = await tool.execute({ name: "Layout", depth: 2 });
  assert.match(tree, /^# Component tree of Layout \(depth 2\)/);
  assert.match(tree, /Rendered by: App/);
  assert.match(tree, /\n {2}- Header \(src\/components\/Header\.tsx:\d+\) — hooks: useAuth\n/);
  assert.match(tree, /\n {4}- ThemeToggle .* — hooks: useTheme/);
  assert.match(tree, /\n {2}- ProfilePage .* — hooks: useAuth, useFetch, useRef/);
  assert.match(tree, /\n {4}- UserCard .*\n {6}… renders 1 more \(increase depth to expand\)/);

  const shallow = await tool.execute({ name: "Layout", depth: 1 });
  assert.ok(!shallow.includes("ThemeToggle"), "depth limits expansion");

  const provider = await tool.execute({ name: "AuthProvider" });
  assert.match(provider, /hooks: useState · provides: AuthContext/);
});

test("hooks and contexts report their users", async () => {
  const tool = await toolFor(REACT_FIXTURE_ROOT);

  const hook = await tool.execute({ name: "useAuth" });
  assert.match(hook, /^# Hook useAuth/);
  assert.match(hook, /Consumes contexts: AuthContext/);
  assert.match(hook, /Used by: Header, ProfilePage/);

  const context = await tool.execute({ name: "ThemeContext" });
  assert.match(context, /Provided by: ThemeProvider/);
  assert.match(context, /Consumed by: useTheme/);
});

test("non-React, missing and ambiguous names get a clear answer", async (t) => {
  const tool = await toolFor(REACT_FIXTURE_ROOT);
  assert.match(await tool.execute({ name: "AuthState" }), /\(interface\) is not a React component/);
  assert.match(await tool.execute({ name: "Nope" }), /not found/);

  const root = await writeTempProject(t, {
    "a/Card.tsx": `export function Card() { return <div />; }\n`,
    "b/Card.tsx": `export function Card() { return <span />; }\n`,
  });
  const ambiguous = await (await toolFor(root)).execute({ name: "Card" });
  assert.match(ambiguous, /Card \(component in a\/Card\.tsx:1\)/);
  assert.match(ambiguous, /Card \(component in b\/Card\.tsx:1\)/);
});

test("marks repeated subtrees and recursion", async (t) => {
  const root = await writeTempProject(t, {
    "a.tsx": `
      function Leaf() { return <i />; }
      function Shared() { return <Leaf />; }
      function Tree() { return <ul><Tree /></ul>; }
      export function Root() { return <div><Shared /><Shared /><Tree /></div>; }
      function Other() { return <Shared />; }
      export function Top() { return <div><Root /><Other /></div>; }
    `,
  });
  const output = await (await toolFor(root)).execute({ name: "Top", depth: 5 });
  assert.match(output, /- Tree \(a\.tsx:\d+\)\n {6}- Tree \(a\.tsx:\d+\) \[recursive\]/);
  assert.match(output, /- Other \(a\.tsx:\d+\)\n {4}- Shared \(a\.tsx:\d+\) \[subtree shown above\]/);
});

test("a subtree cut off by the depth limit is expanded where it recurs higher up", async (t) => {
  // Regression: a component first reached at the depth limit was recorded as
  // expanded, so a later shallower occurrence claimed "[subtree shown above]"
  // although its children were never listed.
  const root = await writeTempProject(t, {
    "a.tsx": `
      function Leaf() { return <i />; }
      function Shared() { return <Leaf />; }
      function Chain() { return <Shared />; }
      export function Top() { return <div><Chain /><Shared /></div>; }
    `,
  });
  const output = await (await toolFor(root)).execute({ name: "Top", depth: 2 });
  assert.match(output, /\n {4}- Shared \(a\.tsx:\d+\)\n {6}… renders 1 more/);
  assert.match(output, /\n {2}- Shared \(a\.tsx:\d+\)\n {4}- Leaf \(a\.tsx:\d+\)/);
  assert.ok(!output.includes("[subtree shown above]"));
});

test("overview without components lists hooks and contexts", async (t) => {
  const root = await writeTempProject(t, {
    "ctx.ts": `
      import { createContext, useContext } from "react";
      export const Settings = createContext({});
      export function useSettings() { return useContext(Settings); }
    `,
  });
  const index = await buildProjectIndex(root);
  assert.equal(hasReactStructure(index.symbols.values()), true, "a context alone counts as React");
  const overview = await createGetComponentTreeTool(index).execute({});
  assert.match(overview, /0 components, 1 hooks, 1 contexts/);
  assert.match(overview, /Contexts:\n- Settings /);
  assert.match(overview, /Hooks:\n- useSettings /);
});

test("tool registry offers get_component_tree only for React projects", async (t) => {
  const toolNames = async (root: string) => {
    const index = await buildProjectIndex(root);
    return createToolRegistry(createTestAgentConfig(root), index).getDefinitions().map((tool) => tool.name);
  };
  assert.ok((await toolNames(REACT_FIXTURE_ROOT)).includes("get_component_tree"));

  const plainRoot = path.resolve(import.meta.dirname, "..", "test-programs", "verify-index");
  assert.ok(!(await toolNames(plainRoot)).includes("get_component_tree"));

  // `useX` functions alone (e.g. Vue composables) don't make a React project.
  const hooksOnly = await writeTempProject(t, {
    "useCounter.ts": `import { ref } from "vue";\nexport function useCounter() { return ref(0); }\n`,
  });
  assert.ok(!(await toolNames(hooksOnly)).includes("get_component_tree"));
});

test("a repeat collapses only where the earlier listing went at least as deep", async (t) => {
  // App renders A and X; A renders X too. X's first listing (under A, one
  // level down) is cut off sooner than X directly under App can go.
  const root = await writeTempProject(t, {
    "a.tsx": `
      function W() { return <i />; }
      function Z() { return <W />; }
      function Y() { return <Z />; }
      function X() { return <Y />; }
      function A() { return <X />; }
      export function App() { return <div><A /><X /></div>; }
    `,
  });
  const output = await (await toolFor(root)).execute({ name: "App", depth: 3 });
  assert.match(output, /\n {2}- X \(a\.tsx:\d+\)\n {4}- Y \(a\.tsx:\d+\)\n {6}- Z \(a\.tsx:\d+\)\n/, "X under App goes a level deeper");
  assert.ok(!output.includes("[subtree shown above]"));
});

test("overview gives render cycles and recursive components a root", async (t) => {
  const root = await writeTempProject(t, {
    "a.tsx": `
      export function Tree() { return <ul><Tree /></ul>; }
      export function A() { return <B />; }
      export function B() { return <A />; }
    `,
  });
  const overview = await (await toolFor(root)).execute({});
  assert.match(overview, /3 components/);
  assert.match(overview, /- A \(a\.tsx:\d+\)/);
  assert.match(overview, /- Tree \(a\.tsx:\d+\)/);
  assert.ok(!/- B \(/.test(overview), "B hangs under A");
});

test("caps long trees and overviews", async (t) => {
  const widgets = Array.from({ length: 200 }, (_, i) => `W${i}`);
  const root = await writeTempProject(t, {
    "wide.tsx": [
      ...widgets.map((w) => `export function ${w}() { return <i />; }`),
      `export function Wide() { return <div>${widgets.map((w) => `<${w} />`).join("")}</div>; }`,
    ].join("\n"),
    "roots.tsx": Array.from({ length: 45 }, (_, i) => `export function Root${i}() { return <b />; }`).join("\n"),
  });
  const tool = await toolFor(root);

  const tree = await tool.execute({ name: "Wide" });
  const treeLines = tree.split("\n").filter((line) => line.trimStart().startsWith("- "));
  assert.equal(treeLines.length, 150);
  assert.match(tree, /output capped at 150 lines; call again on a subtree or with a smaller depth\.$/);

  const overview = await tool.execute({});
  assert.equal(overview.split("\n").filter((line) => line.startsWith("- ")).length, 40);
  assert.match(overview, /… and 6 more/, "45 lone roots plus Wide");
});

test("clamps depth to 1–10 and rounds it down", async () => {
  const tool = await toolFor(REACT_FIXTURE_ROOT);
  const depthOf = async (depth: number) =>
    /\(depth (\d+)\)/.exec(await tool.execute({ name: "App", depth }))?.[1];
  assert.equal(await depthOf(0), "1");
  assert.equal(await depthOf(-3), "1");
  assert.equal(await depthOf(2.7), "2");
  assert.equal(await depthOf(99), "10");
});

test("overview of a project without React says so", async () => {
  const plainRoot = path.resolve(import.meta.dirname, "..", "test-programs", "verify-index");
  const overview = await (await toolFor(plainRoot)).execute({});
  assert.equal(overview, "No React components, hooks, or contexts found in the project index.");
});

test("graph-aware tools declare the structural trait", async () => {
  const index = await buildProjectIndex(REACT_FIXTURE_ROOT);
  const registry = createToolRegistry(createTestAgentConfig(REACT_FIXTURE_ROOT), index);
  assert.deepEqual(
    [...getStructuralToolNames(registry)].sort(),
    ["find_path", "find_references", "get_component_tree", "get_dependencies", "read_symbol", "search_code_map"],
  );
  assert.equal(registry.getTraits("edit_file").mutating, true);
  assert.equal(registry.getTraits("read_file").stateSensitive, true);
});

test("routes head the overview and trees; stores list their readers", async (t) => {
  const root = await writeTempProject(t, {
    "package.json": JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0", zustand: "5.0.0" } }),
    "app/layout.tsx": `export default function RootLayout({ children }) { return <html>{children}</html>; }`,
    "app/page.tsx": `export default function Home() { return <main />; }`,
    "app/users/page.tsx": `import { Counter } from "../Counter";\nexport default function Users() { return <Counter />; }`,
    "app/Counter.tsx": `"use client";
import { useCartStore } from "./store";
export function Counter() { const items = useCartStore((s) => s.items); return <b>{items}</b>; }
`,
    "app/store.ts": `import { create } from "zustand";\nexport const useCartStore = create(() => ({ items: 0 }));\n`,
  });
  const tool = await toolFor(root);

  const overview = await tool.execute({});
  assert.match(overview, /^# React overview: 2 routes, 4 components, 0 hooks, 0 contexts, 1 stores/);
  assert.match(overview, /Root routes and components .*\n- route \/ \(app\/page\.tsx:1\) — renders 3/);
  assert.match(overview, /Stores:\n- useCartStore \(app\/store\.ts:2\) — read by 1/);

  const tree = await tool.execute({ name: "/" });
  assert.match(tree, /^# Route tree of \/ \(depth 3\)/);
  assert.match(tree, /\n {2}- route \/users \(app\/users\/page\.tsx:2\)\n {4}- Users .*\n {6}- Counter \[client\] \(app\/Counter\.tsx:3\) — consumes: useCartStore\n/);
  assert.match(tree, /\n {2}- RootLayout /);

  assert.match(await tool.execute({ name: "useCartStore" }), /^# Store useCartStore .*\n.*\nRead by: Counter/);
});
