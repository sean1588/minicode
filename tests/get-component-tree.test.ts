import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import type { AgentConfig } from "@sean.holung/minicode-sdk";

import { buildProjectIndex } from "../src/indexer/project-index.js";
import { createGetComponentTreeTool, hasReactSymbols } from "../src/tools/get-component-tree.js";
import { createToolRegistry } from "../src/tools/registry.js";
import { REACT_FIXTURE_ROOT, writeTempProject } from "./react-test-utils.js";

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
  assert.equal(hasReactSymbols(index), true, "a context alone counts as React");
  const overview = await createGetComponentTreeTool(index).execute({});
  assert.match(overview, /0 components, 1 hooks, 1 contexts/);
  assert.match(overview, /Contexts:\n- Settings /);
  assert.match(overview, /Hooks:\n- useSettings /);
});

test("tool registry offers get_component_tree only for React projects", async (t) => {
  const toolNames = async (root: string) => {
    const index = await buildProjectIndex(root);
    const config = { workspaceRoot: root } as AgentConfig;
    return createToolRegistry(config, index).getDefinitions().map((tool) => tool.name);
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
