import assert from "node:assert/strict";
import { test } from "node:test";

import { buildProjectIndex } from "../src/indexer/project-index.js";
import { typescriptPlugin } from "../src/indexer/plugins/typescript.js";
import { normalizeIndexedSymbols } from "../src/indexer/symbol-names.js";
import type { DependencyEdge, IndexedSymbol } from "../src/indexer/types.js";
import { REACT_FIXTURE_ROOT, assertEdge, hasEdge, writeTempProject } from "./test-utils.js";

function indexFiles(files: Record<string, string>): {
  symbols: IndexedSymbol[];
  edges: DependencyEdge[];
} {
  // Same steps as buildProjectIndex, so same-named symbols get distinct ids.
  const byFile = new Map(Object.entries(files).map(([filePath, content]) =>
    [filePath, typescriptPlugin.indexFile(filePath, content)],
  ));
  const symbols = [...normalizeIndexedSymbols(byFile).values()];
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

// -- Role detection --

test("detects function, arrow, memo, forwardRef and class components", () => {
  const { symbols } = indexFiles({
    "ui.tsx": `
      import React, { memo, forwardRef, PureComponent } from "react";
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
    assert.equal(find(symbols, name).role, "component", `${name} should be a component`);
  }
});

test("detects components that only call createElement", () => {
  const { symbols, edges } = indexFiles({
    "a.ts": `
      import React, { createElement } from "react";
      function Child() { return React.createElement("i"); }
      export function Panel() { return createElement(Child, null); }
    `,
  });
  assert.equal(find(symbols, "Child").role, "component");
  assert.equal(find(symbols, "Panel").role, "component");
  assertEdge(edges, "Panel", "renders", "Child");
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
    assert.equal(find(symbols, name).role, undefined, `${name} should have no role`);
  }
});

test("detects hooks by name and records the hooks a symbol uses", () => {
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
  const pick = (s: IndexedSymbol) => ({ role: s.role, uses: s.uses });
  assert.deepEqual(pick(find(symbols, "useCounter")), { role: "hook", uses: ["useState", "useEffect"] });
  assert.deepEqual(pick(find(symbols, "use2D")), { role: "hook", uses: ["useMemo"] });
  assert.equal(find(symbols, "user").role, undefined, "'user' is not a hook name");
  assert.deepEqual(pick(find(symbols, "Counter")), { role: "component", uses: ["useCounter"] });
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
  assert.equal(auth.role, "context");
  assert.equal(auth.exported, true);
  assert.equal(find(symbols, "ThemeContext").role, "context");
  assert.ok(!symbols.some((s) => s.name === "notAContext"), "plain variables stay unindexed");
});

test("indexes memo(Identifier) as a component that renders the wrapped one", () => {
  const { symbols, edges } = indexFiles({
    "a.tsx": `
      import { memo } from "react";
      function CardImpl() { return <div />; }
      export const Card = memo(CardImpl);
      export function Page() { return <Card />; }
    `,
  });
  const card = find(symbols, "Card");
  assert.equal(card.kind, "variable");
  assert.equal(card.role, "component");
  assertEdge(edges, "Card", "renders", "CardImpl");
  assertEdge(edges, "Page", "renders", "Card");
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
  assertEdge(edges, "Parent", "renders", "Child");
  assert.equal(edges.filter((e) => e.from === "Parent" && e.kind === "renders").length, 1, "deduplicated");
  // JSX inside a class component's render() is attributed to the class.
  assertEdge(edges, "Legacy", "renders", "Other");
  assert.ok(!edges.some((e) => e.from === "Legacy.render" && e.kind === "renders"));
});

test("attributes elements in class component fields to the class", () => {
  const { edges } = indexFiles({
    "a.tsx": `
      import { Component } from "react";
      function Header() { return <h1 />; }
      export class Board extends Component {
        renderHeader = () => <Header />;
        render() { return this.renderHeader(); }
      }
    `,
  });
  assertEdge(edges, "Board", "renders", "Header");
});

test("emits uses instead of calls for project hooks", () => {
  const { edges } = indexFiles({
    "a.tsx": `
      export function useAuth() { return 1; }
      export function helper() { return 2; }
      export function Header() { useAuth(); helper(); return <div />; }
    `,
  });
  assertEdge(edges, "Header", "uses", "useAuth");
  assert.ok(!hasEdge(edges, "Header", "calls", "useAuth"));
  assertEdge(edges, "Header", "calls", "helper");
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
  assertEdge(edges, "AuthProvider", "provides", "AuthContext");
  assertEdge(edges, "ThemeProvider", "provides", "ThemeContext");
  assert.ok(!hasEdge(edges, "ThemeProvider", "renders", "ThemeContext"), "a context is not a component");
  assertEdge(edges, "useAuth", "consumes", "AuthContext");
  assertEdge(edges, "useTheme", "consumes", "ThemeContext");
  assertEdge(edges, "Legacy", "consumes", "AuthContext");
  assertEdge(edges, "Direct", "consumes", "ThemeContext");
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
  assertEdge(edges, "Card", "renders", "Leaf");
  assertEdge(edges, "Card", "uses", "useThing");
  assertEdge(edges, "Page", "renders", "Card");
});

test("plain variables don't borrow edges from same-named symbols", () => {
  // Regression: any `const X = ...` whose name resolved to some symbol (a
  // type, a method) had its initializer's calls attributed to that symbol.
  const { edges } = indexFiles({
    "a.ts": `
      function makeStatus() { return 1; }
      function helper() { return 2; }
      export type Status = "on" | "off";
      export const Status = makeStatus();
      class Runner { run() { return 0; } }
      const run = helper();
    `,
  });
  assert.ok(!edges.some((e) => e.from === "Status"), "type Status has no outgoing edges");
  assert.ok(!edges.some((e) => e.from === "Runner.run"), "method run has no outgoing edges");
});

// -- Import-aware resolution --

/** The qualified name of the symbol `name` declared in `file`. */
function idIn(symbols: Iterable<IndexedSymbol>, name: string, file: string): string {
  const symbol = [...symbols].find((s) => s.name === name && s.filePath === file);
  assert.ok(symbol, `expected symbol ${name} in ${file}`);
  return symbol.qualifiedName;
}

test("references resolve to the symbol each import names", async (t) => {
  // Every target name also exists as a decoy elsewhere, so a by-name
  // fallback shows up as an extra or wrong edge.
  const component = (name: string, isDefault = false) =>
    `export ${isDefault ? "default " : ""}function ${name}() { return <div />; }\n`;
  const root = await writeTempProject(t, {
    "src/UserCard.tsx": component("UserCard", true),
    "src/Btn.tsx": `import { memo } from "react";\nfunction Btn() { return <b />; }\nexport default memo(Btn);\n`,
    "src/components/index.ts": `export { Panel } from "./Panel";\nexport * from "./Badge";\nexport { default as Avatar } from "./Avatar";\n`,
    "src/components/Panel.tsx": component("Panel"),
    "src/components/Badge.tsx": component("Badge"),
    "src/components/Avatar.tsx": component("Avatar", true),
    "src/Tabs/Tabs.tsx": component("Tabs"),
    "src/alias/Thing.tsx": component("Thing"),
    "src/util/format.ts": `export function format() { return 1; }\n`,
    "src/types.ts": `export interface Props { id: string }\n`,
    "src/App.tsx": [
      `import { Button } from "@mui/material";`,
      `import Logo from "./logo.svg";`,
      `import Card from "./UserCard";`,
      `import Btn from "./Btn";`,
      `import { Panel, Badge, Avatar } from "./components";`,
      `import { Tabs } from "./Tabs/Tabs";`,
      `import { Thing } from "@/alias/Thing";`,
      `import { format } from "../src/util/format";`,
      `import type { Props } from "./types";`,
      `export function App(props: Props) {`,
      `  format();`,
      `  return <main><Button /><Logo /><Card /><Btn /><Panel /><Badge /><Avatar /><Tabs /><Thing /></main>;`,
      `}`,
    ].join("\n"),
    // Decoys.
    "src/ui/Card.tsx": component("Card"),
    "src/ui/Button.tsx": component("Button"),
    "src/ui/Logo.tsx": component("Logo"),
    "src/legacy/Panel.tsx": component("Panel"),
    "src/legacy/Badge.tsx": component("Badge"),
    "src/legacy/Avatar.tsx": component("Avatar"),
    "src/legacy/Thing.tsx": component("Thing"),
    "src/legacy/format.ts": `export function format() { return 2; }\n`,
    "src/legacy/types.ts": `export interface Props { name: string }\n`,
    "src/ctx.ts": `import { createContext } from "react";\nexport const Tabs = createContext(null);\n`,
  });
  const index = await buildProjectIndex(root);
  const id = (name: string, file: string) => idIn(index.symbols.values(), name, file);
  const app = id("App", "src/App.tsx");
  const edgesOf = (kind: string) =>
    index.dependencyEdges.filter((e) => e.from === app && e.kind === kind).map((e) => e.to).sort();

  assert.deepEqual(edgesOf("renders"), [
    id("UserCard", "src/UserCard.tsx"), // default import under another name
    id("Btn", "src/Btn.tsx"), // `export default memo(Btn)`
    id("Panel", "src/components/Panel.tsx"), // barrel: export { } from
    id("Badge", "src/components/Badge.tsx"), // barrel: export * from
    id("Avatar", "src/components/Avatar.tsx"), // barrel: export { default as }
    id("Tabs", "src/Tabs/Tabs.tsx"),
    id("Thing", "src/alias/Thing.tsx"), // path alias, matched by suffix
  ].sort(), "no edges to the package's Button, the asset Logo, or decoys");
  assert.deepEqual(edgesOf("provides"), [], "a component tag is not read as a same-named context");
  assert.deepEqual(edgesOf("calls"), [id("format", "src/util/format.ts")], "`../` specifier");
  assert.deepEqual(edgesOf("references"), [id("Props", "src/types.ts")], "type-only import");
});

test("imports from workspace packages fall back to lookup by name", async (t) => {
  const root = await writeTempProject(t, {
    "packages/ui/package.json": `{ "name": "@acme/ui" }`,
    "packages/ui/src/Widget.tsx": `export function Widget() { return <div />; }\n`,
    "packages/ui/src/Gadget.tsx": `export function Gadget() { return <div />; }\n`,
    "app/Main.tsx": [
      `import { Widget } from "@acme/ui";`,
      `import { Gadget } from "@other/ui";`,
      `export function Main() { return <><Widget /><Gadget /></>; }`,
    ].join("\n"),
  });
  const edges = (await buildProjectIndex(root)).dependencyEdges;
  assertEdge(edges, "Main", "renders", "Widget");
  assert.ok(!hasEdge(edges, "Main", "renders", "Gadget"), "a third-party package's Gadget isn't the project's");
});

test("names a file doesn't import still resolve in the file, then project-wide", () => {
  const { symbols, edges } = indexFiles({
    "a.ts": `function local() { return 1; }\nexport function run(): GlobalThing { local(); return shared(); }\n`,
    "b.ts": `export function local() { return 2; }\nexport function shared() { return 3; }\n`,
    "globals.d.ts": `interface GlobalThing { id: string }\n`,
  });
  const runCalls = edges.filter((e) => e.from === "run" && e.kind === "calls").map((e) => e.to).sort();
  assert.deepEqual(runCalls, [idIn(symbols, "local", "a.ts"), "shared"].sort(), "same-file local wins");
  assertEdge(edges, "run", "references", "GlobalThing");
});

test("resolves imports when project paths use backslashes", () => {
  const { symbols, edges } = indexFiles({
    "src\\ui\\Button.tsx": `export function Button() { return <button />; }\n`,
    "src\\legacy\\Button.tsx": `export function Button() { return <input />; }\n`,
    "src\\Page.tsx": `import { Button } from "./ui/Button";\nexport function Page() { return <Button />; }\n`,
  });
  const renders = edges.filter((e) => e.from === "Page" && e.kind === "renders").map((e) => e.to);
  assert.deepEqual(renders, [idIn(symbols, "Button", "src\\ui\\Button.tsx")]);
});

test("hooks get the hook role only in React code", () => {
  const { symbols, edges } = indexFiles({
    "config.ts": `export function useConfig() { return load(); }\nfunction load() { return {}; }\n`,
    "main.ts": `import { useConfig } from "./config";\nexport function main() { return useConfig(); }\n`,
    "auth.ts": `import { useContext } from "react";\nexport function useAuth() { return useContext(null); }\n`,
    "session.ts": `import { useAuth } from "./auth";\nexport function useSession() { return useAuth(); }\n`,
  });
  assert.equal(find(symbols, "useConfig").role, undefined, "no React evidence in config.ts");
  assertEdge(edges, "main", "calls", "useConfig");
  assert.equal(find(symbols, "useAuth").role, "hook", "imports React");
  assert.equal(find(symbols, "useSession").role, "hook", "composes a project hook");
  assertEdge(edges, "useSession", "uses", "useAuth");
});

test("records aliased hooks under their exported names", () => {
  const { symbols } = indexFiles({
    "auth.ts": `import { useContext } from "react";\nexport function useAuth() { return useContext(null); }\n`,
    "Header.tsx": `import { useAuth as useSession } from "./auth";\nimport { useState as useS } from "react";\nexport function Header() { useSession(); useS(0); return <div />; }\n`,
  });
  assert.deepEqual(find(symbols, "Header").uses, ["useAuth", "useState"]);
});

test("wrappers and base classes only make components with React evidence", () => {
  const { symbols } = indexFiles({
    "cache.ts": `import { memo } from "./memo";\nfunction fetchUser() { return 1; }\nexport const getUser = memo(fetchUser);\n`,
    "ecs.ts": `export class Component { update() {} }\nexport class Physics extends Component { update() {} }\n`,
    "View.tsx": `import * as R from "react";\nexport class View extends R.Component { render() { return null; } }\n`,
  });
  assert.equal(find(symbols, "getUser").role, undefined, "lowercase memo() result");
  assert.equal(find(symbols, "Physics").role, undefined, "the project's own Component base");
  assert.equal(find(symbols, "View").role, "component", "namespace import of React");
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
      export const Field = memo(forwardRef((props, ref) => {
        return <input ref={ref} />;
      }));
      export const Long = () => (
        <div>
          <span />
        </div>
      );
      const inc = (x: number) => x + 1;
    `,
  });
  assert.equal(find(symbols, "Card").signature, "Card = ({ title }: { title: string }) =>");
  assert.equal(find(symbols, "Avatar").signature, "Avatar = memo(({ src }: { src: string }) => …)");
  assert.equal(find(symbols, "Field").signature, "Field = memo(forwardRef((props, ref) => …))");
  assert.equal(find(symbols, "Long").signature, "Long = () => …");
  assert.equal(find(symbols, "inc").signature, "inc = (x: number) => x + 1", "short one-liners stay whole");
});

test("class signatures keep type arguments that contain braces", () => {
  const { symbols } = indexFiles({
    "a.tsx": `export class Panel extends Component<{ title: string }> {\n  render() { return null; }\n}\n`,
  });
  assert.equal(find(symbols, "Panel").signature, "export class Panel extends Component<{ title: string }>");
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

// -- Fixture project and labels --

test("fixture project: component hierarchy, hooks and contexts", async () => {
  const index = await buildProjectIndex(REACT_FIXTURE_ROOT);
  const edges = index.dependencyEdges;

  assertEdge(edges, "App", "renders", "Layout");
  assertEdge(edges, "Layout", "renders", "ProfilePage");
  assertEdge(edges, "ProfilePage", "renders", "TextInput");
  assertEdge(edges, "ProfilePage", "uses", "useFetch");
  assertEdge(edges, "LegacyPanel", "renders", "UserCard");
  assertEdge(edges, "ThemeProvider", "provides", "ThemeContext");
  assertEdge(edges, "useAuth", "consumes", "AuthContext");

  const codeMap = index.getCodeMap(4000).text;
  assert.match(codeMap, /- App \(component\)/);
  assert.match(codeMap, /- useFetch \(hook\)/);
  assert.match(codeMap, /- AuthContext \(context\)/);
});

test("display names of same-named symbols use the role label", async (t) => {
  const root = await writeTempProject(t, {
    "a.tsx": `export type Card = { id: string };\nexport function Card() { return <div />; }\n`,
  });
  const index = await buildProjectIndex(root);
  const names = [...index.symbols.values()].map((s) => s.displayName).sort();
  assert.deepEqual(names, ["Card (component)", "Card (type)"]);
});

test("overloads: display names count by label, qualified names by kind", () => {
  // Pins and annotations key on qualified names, so those must not change
  // when a role is detected; display names can use the friendlier label.
  const { symbols } = indexFiles({
    "a.tsx": [
      `export type Card = { id: string };`,
      `export function Card(props: { id: string }): JSX.Element;`,
      `export function Card(props: { name: string }): JSX.Element;`,
      `export function Card(props: any) { return <div />; }`,
    ].join("\n"),
  });
  const names = symbols.map((s) => [s.displayName, s.qualifiedName]);
  assert.deepEqual(names, [
    ["Card (type)", "Card#type"],
    ["Card (function:2)", "Card#function:2"],
    ["Card (function:3)", "Card#function:3"],
    ["Card (component)", "Card#function:4"],
  ]);
});

test("detects React in .jsx files", () => {
  const { symbols, edges } = indexFiles({
    "App.jsx": `import { useState } from "react";\nexport function useToggle() { return useState(false); }\nfunction Child() { return <i />; }\nexport function App() { useToggle(); return <Child />; }\n`,
  });
  assert.equal(find(symbols, "App").role, "component");
  assert.equal(find(symbols, "useToggle").role, "hook");
  assertEdge(edges, "App", "renders", "Child");
  assertEdge(edges, "App", "uses", "useToggle");
});

test("one-line expression bodies over 120 characters are elided", () => {
  const decl = `label = (user: { first: string; last: string }) => \`\${user.first} \${user.last}\`.trim().toUpperCase().padEnd(40, "-").slice(0, 80)`;
  assert.ok(decl.length > 120, "the threshold applies to the declaration text");
  const { symbols } = indexFiles({ "a.ts": `export const ${decl};` });
  assert.equal(find(symbols, "label").signature, "label = (user: { first: string; last: string }) => …");
});
