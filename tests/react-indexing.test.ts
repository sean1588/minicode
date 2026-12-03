import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { AgentConfig } from "@sean.holung/minicode-sdk";

import { buildProjectIndex } from "../src/indexer/project-index.js";
import { typescriptPlugin } from "../src/indexer/plugins/typescript.js";
import type { DependencyEdge, IndexedSymbol } from "../src/indexer/types.js";
import { createGetComponentTreeTool, hasReactSymbols } from "../src/tools/get-component-tree.js";
import { createToolRegistry } from "../src/tools/registry.js";

const FIXTURE_ROOT = path.resolve(import.meta.dirname, "..", "test-programs", "react-app");

function indexFiles(files: Record<string, string>): {
  symbols: IndexedSymbol[];
  edges: DependencyEdge[];
} {
  const symbols = Object.entries(files).flatMap(([filePath, content]) =>
    typescriptPlugin.indexFile(filePath, content),
  );
  const edges = typescriptPlugin.resolveDependencies(
    symbols,
    new Map(Object.entries(files)),
  );
  return { symbols, edges };
}

function find(symbols: IndexedSymbol[], name: string): IndexedSymbol {
  const symbol = symbols.find((s) => s.qualifiedName === name);
  assert.ok(symbol, `expected symbol ${name}`);
  return symbol;
}

function hasEdge(edges: DependencyEdge[], from: string, kind: string, to: string): boolean {
  return edges.some((e) => e.from === from && e.kind === kind && e.to === to);
}

// -- Role detection --

test("detects function, arrow, memo, forwardRef and class components", () => {
  const { symbols } = indexFiles({
    "ui.tsx": `
      import React, { memo, forwardRef } from "react";
      export function Card() { return <div />; }
      export const Badge = ({ label }: { label: string }) => <span>{label}</span>;
      export const Avatar = memo(function Avatar() { return <img />; });
      export const Field = React.forwardRef((props, ref) => <input ref={ref} />);
      export const Both = memo(forwardRef((props, ref) => <input ref={ref} />));
      export class Legacy extends React.Component { render() { return <p />; } }
      export class Pure extends PureComponent { render() { return null; } }
    `,
  });
  for (const name of ["Card", "Badge", "Avatar", "Field", "Both", "Legacy", "Pure"]) {
    assert.equal(find(symbols, name).react?.role, "component", `${name} should be a component`);
  }
});

test("does not mark non-components as components", () => {
  const { symbols } = indexFiles({
    "util.tsx": `
      export function Parser() { return { parse: () => 1 }; }
      export function renderRow() { return <tr />; }
      export class Store { get() { return 1; } }
      export const formatName = (n: string) => n.trim();
    `,
  });
  for (const name of ["Parser", "renderRow", "Store", "formatName"]) {
    assert.equal(find(symbols, name).react, undefined, `${name} should have no React role`);
  }
});

test("detects hooks by name and records the hooks a symbol calls", () => {
  const { symbols } = indexFiles({
    "hooks.tsx": `
      import React, { useState, useEffect } from "react";
      export function useCounter() {
        const [n, setN] = useState(0);
        useEffect(() => {}, []);
        useState(1);
        return [n, setN];
      }
      export const use2D = () => React.useMemo(() => 1, []);
      export function user() { return 1; }
      export function Counter() {
        const [n] = useCounter();
        return <span>{n}</span>;
      }
    `,
  });
  assert.deepEqual(find(symbols, "useCounter").react, { role: "hook", hooks: ["useState", "useEffect"] });
  assert.deepEqual(find(symbols, "use2D").react, { role: "hook", hooks: ["useMemo"] });
  assert.equal(find(symbols, "user").react, undefined, "'user' is not a hook name");
  assert.deepEqual(find(symbols, "Counter").react, { role: "component", hooks: ["useCounter"] });
});

test("indexes createContext variables as contexts", () => {
  const { symbols } = indexFiles({
    "ctx.tsx": `
      import React, { createContext } from "react";
      export const AuthContext = createContext<{ user: string } | null>(null);
      const ThemeContext = React.createContext("light");
      const notAContext = makeThing();
    `,
  });
  const auth = find(symbols, "AuthContext");
  assert.equal(auth.kind, "variable");
  assert.equal(auth.react?.role, "context");
  assert.equal(auth.exported, true);
  assert.equal(find(symbols, "ThemeContext").react?.role, "context");
  assert.ok(!symbols.some((s) => s.name === "notAContext"), "plain variables stay unindexed");
});

// -- Edges --

test("emits renders edges for JSX and createElement, skipping intrinsic elements", () => {
  const { edges } = indexFiles({
    "app.tsx": `
      import React from "react";
      function Child() { return <div />; }
      function Other() { return <span />; }
      export function Parent() {
        return <section><Child /><Child>text</Child></section>;
      }
      export class Legacy extends React.Component {
        render() { return React.createElement(Other, {}); }
      }
    `,
  });
  assert.ok(hasEdge(edges, "Parent", "renders", "Child"));
  assert.equal(edges.filter((e) => e.from === "Parent" && e.kind === "renders").length, 1, "deduplicated");
  // JSX inside a class component's render() is attributed to the class.
  assert.ok(hasEdge(edges, "Legacy", "renders", "Other"));
  assert.ok(!edges.some((e) => e.from === "Legacy.render" && e.kind === "renders"));
});

test("emits uses_hook instead of calls for project hooks", () => {
  const { edges } = indexFiles({
    "a.tsx": `
      export function useAuth() { return 1; }
      export function helper() { return 2; }
      export function Header() { useAuth(); helper(); return <div />; }
    `,
  });
  assert.ok(hasEdge(edges, "Header", "uses_hook", "useAuth"));
  assert.ok(!hasEdge(edges, "Header", "calls", "useAuth"));
  assert.ok(hasEdge(edges, "Header", "calls", "helper"), "non-hook calls are unchanged");
});

test("emits provides and consumes edges for contexts", () => {
  const { edges } = indexFiles({
    "ctx.tsx": `
      import React, { createContext, useContext, use } from "react";
      export const AuthContext = createContext(null);
      export const ThemeContext = createContext("light");
      export function AuthProvider({ children }) {
        return <AuthContext.Provider value={null}>{children}</AuthContext.Provider>;
      }
      export const ThemeProvider = ({ children }) => <ThemeContext value="dark">{children}</ThemeContext>;
      export function useAuth() { return useContext(AuthContext); }
      export function useTheme() { return use(ThemeContext); }
      export function Legacy() { return <AuthContext.Consumer>{(v) => v}</AuthContext.Consumer>; }
      export function Direct() { React.useContext(ThemeContext); return <p />; }
    `,
  });
  assert.ok(hasEdge(edges, "AuthProvider", "provides", "AuthContext"));
  assert.ok(hasEdge(edges, "ThemeProvider", "provides", "ThemeContext"));
  assert.ok(!hasEdge(edges, "ThemeProvider", "renders", "ThemeContext"), "a context is not a component");
  assert.ok(hasEdge(edges, "useAuth", "consumes", "AuthContext"));
  assert.ok(hasEdge(edges, "useTheme", "consumes", "ThemeContext"));
  assert.ok(hasEdge(edges, "Legacy", "consumes", "AuthContext"));
  assert.ok(hasEdge(edges, "Direct", "consumes", "ThemeContext"));
});

test("resolves memo-wrapped components as edge sources and targets", () => {
  const { edges } = indexFiles({
    "a.tsx": `
      import { memo } from "react";
      function useThing() { return 1; }
      export const Leaf = () => <i />;
      export const Card = memo(() => { useThing(); return <Leaf />; });
      export function Page() { return <Card />; }
    `,
  });
  assert.ok(hasEdge(edges, "Card", "renders", "Leaf"));
  assert.ok(hasEdge(edges, "Card", "uses_hook", "useThing"));
  assert.ok(hasEdge(edges, "Page", "renders", "Card"));
});

// -- Signatures --

test("variable function signatures stop at the body", () => {
  const { symbols } = indexFiles({
    "a.tsx": `
      export const Card = ({ title }: { title: string }) => {
        const upper = title.toUpperCase();
        return <h2>{upper}</h2>;
      };
      export const Avatar = memo(({ src }: { src: string }) => {
        return <img src={src} />;
      });
      export const Long = () => (
        <div>
          <span />
        </div>
      );
      const inc = (x: number) => x + 1;
    `,
  });
  assert.equal(find(symbols, "Card").signature, "Card = ({ title }: { title: string }) =>");
  assert.equal(find(symbols, "Avatar").signature, "Avatar = memo(({ src }: { src: string }) =>");
  assert.equal(find(symbols, "Long").signature, "Long = () => …");
  assert.equal(find(symbols, "inc").signature, "inc = (x: number) => x + 1", "short one-liners stay whole");
});

test("signatures are correct in files that start with a comment", () => {
  // Regression: offsets were sliced from sourceFile.getText(), which drops the
  // file's leading trivia, so a header comment shifted every signature.
  const { symbols } = indexFiles({
    "a.ts": `// header comment\n/* and another */\nexport function greet(name: string): string {\n  return name;\n}\nexport class Greeter extends Base {\n  run() {}\n}\nexport const shout = (s: string) => {\n  return s;\n};\n`,
  });
  assert.equal(find(symbols, "greet").signature, "export function greet(name: string): string");
  assert.equal(find(symbols, "Greeter").signature, "export class Greeter extends Base");
  assert.equal(find(symbols, "shout").signature, "shout = (s: string) =>");
});

// -- Fixture project, code map and tool --

test("fixture project: component hierarchy, hooks and contexts", async () => {
  const index = await buildProjectIndex(FIXTURE_ROOT);
  const edges = index.dependencyEdges;

  assert.ok(hasEdge(edges, "App", "renders", "Layout"));
  assert.ok(hasEdge(edges, "Layout", "renders", "ProfilePage"));
  assert.ok(hasEdge(edges, "ProfilePage", "renders", "TextInput"));
  assert.ok(hasEdge(edges, "ProfilePage", "uses_hook", "useFetch"));
  assert.ok(hasEdge(edges, "LegacyPanel", "renders", "UserCard"));
  assert.ok(hasEdge(edges, "ThemeProvider", "provides", "ThemeContext"));
  assert.ok(hasEdge(edges, "useAuth", "consumes", "AuthContext"));

  const codeMap = index.getCodeMap(4000).text;
  assert.match(codeMap, /- App \(component\)/);
  assert.match(codeMap, /- useFetch \(hook\)/);
  assert.match(codeMap, /- AuthContext \(context\)/);
});

test("get_component_tree renders trees, hooks, contexts and an overview", async () => {
  const index = await buildProjectIndex(FIXTURE_ROOT);
  assert.equal(hasReactSymbols(index), true);
  const tool = createGetComponentTreeTool(index);

  const overview = await tool.execute({});
  assert.match(overview, /12 components, 3 hooks, 2 contexts/);
  assert.match(overview, /- App \(src\/App\.tsx:\d+\) — renders 3/);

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

  const hook = await tool.execute({ name: "useAuth" });
  assert.match(hook, /^# Hook useAuth/);
  assert.match(hook, /Consumes contexts: AuthContext/);
  assert.match(hook, /Used by: Header, ProfilePage/);

  const context = await tool.execute({ name: "ThemeContext" });
  assert.match(context, /Provided by: ThemeProvider/);
  assert.match(context, /Consumed by: useTheme/);

  assert.match(await tool.execute({ name: "AuthState" }), /\(interface\) is not a React component/);
  assert.match(await tool.execute({ name: "Nope" }), /not found/);
});

test("get_component_tree marks repeated subtrees and recursion", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "minicode-react-tree-"));
  await writeFile(path.join(root, "a.tsx"), `
    function Leaf() { return <i />; }
    function Shared() { return <Leaf />; }
    function Tree() { return <ul><Tree /></ul>; }
    export function Root() { return <div><Shared /><Shared /><Tree /></div>; }
    function Other() { return <Shared />; }
    export function Top() { return <div><Root /><Other /></div>; }
  `);
  const index = await buildProjectIndex(root);
  const output = await createGetComponentTreeTool(index).execute({ name: "Top", depth: 5 });
  assert.match(output, /- Tree \(a\.tsx:\d+\)\n {6}- Tree \(a\.tsx:\d+\) \[recursive\]/);
  assert.match(output, /- Other \(a\.tsx:\d+\)\n {4}- Shared \(a\.tsx:\d+\) \[subtree shown above\]/);
});

test("tool registry offers get_component_tree only for React projects", async () => {
  const config = { workspaceRoot: FIXTURE_ROOT } as AgentConfig;
  const reactIndex = await buildProjectIndex(FIXTURE_ROOT);
  const toolNames = (index: Parameters<typeof createToolRegistry>[1], root: string) =>
    createToolRegistry({ ...config, workspaceRoot: root }, index).getDefinitions().map((t) => t.name);
  assert.ok(toolNames(reactIndex, FIXTURE_ROOT).includes("get_component_tree"));

  const plainRoot = path.resolve(import.meta.dirname, "..", "test-programs", "verify-index");
  const plainIndex = await buildProjectIndex(plainRoot);
  assert.equal(hasReactSymbols(plainIndex), false);
  assert.ok(!toolNames(plainIndex, plainRoot).includes("get_component_tree"));
});
