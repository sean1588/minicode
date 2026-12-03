import assert from "node:assert/strict";
import { test } from "node:test";

import { buildProjectIndex } from "../src/indexer/project-index.js";
import { typescriptPlugin } from "../src/indexer/plugins/typescript.js";
import type { DependencyEdge, IndexedSymbol } from "../src/indexer/types.js";
import { REACT_FIXTURE_ROOT, assertEdge, hasEdge, writeTempProject } from "./react-test-utils.js";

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

test("resolves components through imports when names collide", async (t) => {
  const root = await writeTempProject(t, {
    "src/ui/Button.tsx": `export function Button() { return <button />; }\n`,
    "src/legacy/Button.tsx": `export function Button() { return <input type="button" />; }\n`,
    "src/Page.tsx": `import { Button } from "./ui/Button.js";\nexport function Page() { return <Button />; }\n`,
    "src/Old.tsx": `import { Button as LegacyButton } from "./legacy/Button";\nexport function Old() { return <LegacyButton />; }\n`,
  });
  const index = await buildProjectIndex(root);
  const buttonIn = (dir: string) =>
    [...index.symbols.values()].find((s) => s.name === "Button" && s.filePath.includes(dir))!.qualifiedName;
  const rendersOf = (from: string) =>
    index.dependencyEdges.filter((e) => e.from === from && e.kind === "renders").map((e) => e.to);

  assert.deepEqual(rendersOf("Page"), [buttonIn("ui")]);
  assert.deepEqual(rendersOf("Old"), [buttonIn("legacy")]);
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
