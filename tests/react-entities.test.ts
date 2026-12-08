import assert from "node:assert/strict";
import { test } from "node:test";

import { normalizeIndexedSymbols } from "../src/indexer/symbol-names.js";
import { typescriptPlugin } from "../src/indexer/plugins/typescript.js";
import { defaultExportName, joinRoutePath, nextRouteFile, parentRoutePath } from "../src/indexer/plugins/react.js";
import type { DependencyEdge, IndexedSymbol } from "../src/indexer/types.js";
import { assertEdge, hasEdge } from "./test-utils.js";

function indexFiles(
  files: Record<string, string>,
  dependencies: string[] = [],
): { symbols: IndexedSymbol[]; edges: DependencyEdge[] } {
  const context = { dependencies: new Set(dependencies) };
  const byFile = new Map(Object.entries(files).map(([filePath, content]) =>
    [filePath, typescriptPlugin.indexFile(filePath, content, context)],
  ));
  const symbols = [...normalizeIndexedSymbols(byFile).values()];
  const edges = typescriptPlugin.resolveDependencies(symbols, new Map(Object.entries(files)));
  return { symbols, edges };
}

function roleOf(symbols: IndexedSymbol[], name: string): string | undefined {
  const symbol = symbols.find((s) => s.qualifiedName === name);
  assert.ok(symbol, `expected symbol ${name}; have ${symbols.map((s) => s.qualifiedName).join(", ")}`);
  return symbol.role;
}

// -- Component patterns --

test("HOC-wrapped components are components that render what they wrap", () => {
  const { symbols, edges } = indexFiles({
    "src/Profile.tsx": `
      import { observer } from "mobx-react-lite";
      import { connect } from "react-redux";
      import { withRouter } from "react-router";
      function Card() { return <div />; }
      export const Profile = observer(() => <Card />);
      export const Connected = connect((s) => s)(Card);
      export const Routed = withRouter(connect(null)(Card));
      export const Settings = withDefaults(baseSettings);
    `,
  });
  assert.equal(roleOf(symbols, "Profile"), "component");
  assert.equal(roleOf(symbols, "Connected"), "component");
  assert.equal(roleOf(symbols, "Routed"), "component");
  assertEdge(edges, "Connected", "renders", "Card");
  assertEdge(edges, "Routed", "renders", "Card");
  assertEdge(edges, "Profile", "renders", "Card");
  assert.ok(!symbols.some((s) => s.name === "Settings"), "a HOC-shaped call on a value isn't a component");
});

test("lazy, dynamic and loadable components render the module they load", () => {
  const { symbols, edges } = indexFiles({
    "src/App.tsx": `
      import { lazy } from "react";
      import dynamic from "next/dynamic";
      const Settings = lazy(() => import("./Settings"));
      const Chart = dynamic(() => import("./charts").then((m) => ({ default: m.Chart })), { ssr: false });
      export function App() { return <><Settings /><Chart /></>; }
    `,
    "src/Settings.tsx": `export default function SettingsPage() { return <form />; }`,
    "src/charts.tsx": `export function Chart() { return <svg />; }`,
  });
  assert.equal(roleOf(symbols, "Settings"), "component");
  assertEdge(edges, "App", "renders", "Settings");
  assertEdge(edges, "Settings", "renders", "SettingsPage");
  assertEdge(edges, "Chart#variable@src/App.tsx:5", "renders", "Chart#function@src/charts.tsx:1");
});

test("styled components are components, rendering the component they style", () => {
  const { symbols, edges } = indexFiles({
    "src/ui.tsx": `
      import styled from "styled-components";
      import { Link } from "./Link";
      export const Title = styled.h1\`font-size: 2em;\`;
      export const NavLink = styled(Link)\`color: red;\`;
      export const Box = styled.div.attrs({ role: "region" })\`padding: 4px;\`;
      export const Panel = styled.section({ padding: 4 });
      export const heading = css\`font-weight: bold;\`;
    `,
    "src/Link.tsx": `export function Link() { return <a />; }`,
  });
  for (const name of ["Title", "NavLink", "Box", "Panel"]) {
    assert.equal(roleOf(symbols, name), "component", name);
  }
  assertEdge(edges, "NavLink", "renders", "Link");
  assert.ok(!symbols.some((s) => s.name === "heading"));
});

test("a file without a styled import keeps styled-looking calls plain", () => {
  const { symbols } = indexFiles({
    "src/x.ts": "export const Title = styled.h1`x`;",
  });
  assert.ok(!symbols.some((s) => s.name === "Title"));
});

test("components that only return their children are components", () => {
  const { symbols } = indexFiles({
    "src/Gate.tsx": `
      import type { ReactNode } from "react";
      export function Gate({ allowed, children }: { allowed: boolean; children: ReactNode }) {
        return allowed ? children : null;
      }
      export const Passthrough = (props: { children: ReactNode }) => props.children;
      export function Helper(list: string[]) { return list.map((x) => x); }
    `,
  });
  assert.equal(roleOf(symbols, "Gate"), "component");
  assert.equal(roleOf(symbols, "Passthrough"), "component");
  assert.equal(roleOf(symbols, "Helper"), undefined);
});

test("anonymous default exports are named after their file", () => {
  const { symbols, edges } = indexFiles({
    "src/components/Banner/index.tsx": `export default function () { return <header />; }`,
    "src/hooks/useToggle.ts": `import { useState } from "react";\nexport default function () { return useState(false); }`,
    "src/utils/format-date.ts": `export default (date: Date) => date.toISOString();`,
    "src/Page.tsx": `import Banner from "./components/Banner";\nexport function Page() { return <Banner />; }`,
  });
  assert.equal(roleOf(symbols, "Banner"), "component");
  assert.equal(roleOf(symbols, "useToggle"), "hook");
  assert.equal(roleOf(symbols, "formatDate"), undefined);
  assertEdge(edges, "Page", "renders", "Banner");
});

test("default export names follow file conventions", () => {
  assert.equal(defaultExportName("src/components/Button/index.tsx"), "Button");
  assert.equal(defaultExportName("app/users/[id]/page.tsx"), "IdPage");
  assert.equal(defaultExportName("app/(marketing)/page.tsx"), "Page");
  assert.equal(defaultExportName("app/dashboard/layout.tsx"), "DashboardLayout");
  assert.equal(defaultExportName("src/useAuth.ts"), "useAuth");
  assert.equal(defaultExportName("src/404.tsx"), "Default404");
});

// -- Routes --

test("React Router <Route> elements become routes nested by path", () => {
  const { symbols, edges } = indexFiles({
    "src/App.tsx": `
      import { Routes, Route } from "react-router-dom";
      import { Home, Users, UserDetail, Layout, NotFound } from "./pages";
      export function App() {
        return (
          <Routes>
            <Route element={<Layout />}>
              <Route path="/" element={<Home />} />
              <Route path="users" element={<Users />}>
                <Route path=":id" Component={UserDetail} />
              </Route>
            </Route>
            <Route path="*" element={<NotFound />} />
          </Routes>
        );
      }
    `,
    "src/pages.tsx": `
      export function Home() { return <main />; }
      export function Users() { return <main />; }
      export function UserDetail() { return <main />; }
      export function Layout() { return <main />; }
      export function NotFound() { return <main />; }
    `,
  });
  for (const path of ["/", "users", "users/:id", "*"]) assert.equal(roleOf(symbols, path), "route", path);
  assertEdge(edges, "App", "renders", "/");
  assertEdge(edges, "App", "renders", "users");
  assertEdge(edges, "users", "renders", "users/:id");
  assertEdge(edges, "users", "renders", "Users");
  assertEdge(edges, "users/:id", "renders", "UserDetail");
  assertEdge(edges, "App", "renders", "Layout");
  assert.ok(!hasEdge(edges, "App", "renders", "Users"), "a route's element hangs under the route");
});

test("route objects in createBrowserRouter, through a variable, with lazy modules", () => {
  const { symbols, edges } = indexFiles({
    "src/router.tsx": `
      import { createBrowserRouter } from "react-router-dom";
      import { Root } from "./Root";
      const routes = [
        {
          path: "/",
          element: <Root />,
          children: [
            { index: true, element: <Root /> },
            { path: "settings", lazy: () => import("./Settings") },
          ],
        },
      ];
      export const router = createBrowserRouter(routes);
    `,
    "src/Root.tsx": `export function Root() { return <div />; }`,
    "src/Settings.tsx": `export function Component() { return <form />; }`,
  });
  assert.equal(roleOf(symbols, "/settings"), "route");
  assertEdge(edges, "/", "renders", "Root");
  assertEdge(edges, "/", "renders", "/settings");
  assertEdge(edges, "/settings", "renders", "Component");
});

test("<Route> needs a router import", () => {
  const { symbols } = indexFiles({
    "src/App.tsx": `
      import { Route } from "./my-route";
      export function App() { return <Route path="/x" />; }
    `,
  });
  assert.ok(!symbols.some((s) => s.role === "route"));
});

test("TanStack file routes render their component and nest by path", () => {
  const { symbols, edges } = indexFiles({
    "src/routes/posts.tsx": `
      import { createFileRoute } from "@tanstack/react-router";
      export const Route = createFileRoute("/posts")({ component: Posts });
      function Posts() { return <ul />; }
    `,
    "src/routes/posts.$id.tsx": `
      import { createFileRoute } from "@tanstack/react-router";
      export const Route = createFileRoute("/posts/$id")({ component: Post });
      function Post() { return <article />; }
    `,
  });
  assert.equal(roleOf(symbols, "/posts"), "route");
  assertEdge(edges, "/posts", "renders", "Posts");
  assertEdge(edges, "/posts/$id", "renders", "Post");
  assertEdge(edges, "/posts", "renders", "/posts/$id");
});

test("Next.js app router pages are routes wrapped by their layouts", () => {
  const files = {
    "app/layout.tsx": `export default function RootLayout({ children }) { return <html>{children}</html>; }`,
    "app/page.tsx": `export default function Home() { return <main />; }`,
    "app/dashboard/layout.tsx": `export default function DashboardLayout({ children }) { return <section>{children}</section>; }`,
    "app/dashboard/settings/page.tsx": `export default function Settings() { return <form />; }`,
    "app/(marketing)/about/page.tsx": `export default () => <p />;`,
  };
  const { symbols, edges } = indexFiles(files, ["next", "react"]);
  for (const path of ["/", "/dashboard/settings", "/about"]) assert.equal(roleOf(symbols, path), "route", path);
  assertEdge(edges, "/", "renders", "Home");
  assertEdge(edges, "/", "renders", "RootLayout");
  assertEdge(edges, "/", "renders", "/dashboard/settings");
  assertEdge(edges, "/dashboard/settings", "renders", "Settings");
  assertEdge(edges, "/dashboard/settings", "renders", "DashboardLayout");
  assertEdge(edges, "/about", "renders", "AboutPage");

  const withoutNext = indexFiles(files, ["react"]);
  assert.ok(!withoutNext.symbols.some((s) => s.role === "route"), "only in projects that depend on next");
});

test("Next.js pages router routes skip api and special files", () => {
  const { symbols, edges } = indexFiles({
    "pages/index.tsx": `export default function Home() { return <main />; }`,
    "pages/blog/[slug].tsx": `export default function Post() { return <article />; }`,
    "pages/_app.tsx": `export default function App({ Component }) { return <Component />; }`,
    "pages/api/hello.ts": `export default function handler(req, res) { res.end(); }`,
  }, ["next"]);
  assert.deepEqual(
    symbols.filter((s) => s.role === "route").map((s) => s.name).sort(),
    ["/", "/blog/[slug]"],
  );
  assertEdge(edges, "/blog/[slug]", "renders", "Post");
  assertEdge(edges, "/", "renders", "/blog/[slug]");
});

test("route path helpers", () => {
  assert.equal(joinRoutePath("/users", ":id"), "/users/:id");
  assert.equal(joinRoutePath("/", "about"), "/about");
  assert.equal(joinRoutePath("/users", "/admin"), "/admin");
  assert.equal(joinRoutePath(undefined, "users"), "users");
  assert.equal(parentRoutePath("/a/b/c", ["/", "/a", "/a/b/c"]), "/a");
  assert.equal(parentRoutePath("/", ["/"]), undefined);
  assert.deepEqual(nextRouteFile("src/app/(shop)/cart/@modal/page.tsx", new Set(["next"])), {
    kind: "page",
    path: "/cart",
    router: "src/app",
  });
  assert.equal(nextRouteFile("app/page.tsx", new Set(["react"])), undefined);
});

// -- Client and server directives --

test("use client marks a file's React symbols; use server marks server actions", () => {
  const { symbols } = indexFiles({
    "app/Counter.tsx": `"use client";
      import { useState } from "react";
      export function Counter() { const [n] = useState(0); return <b>{n}</b>; }
      export function useCount() { return useState(0); }
      export const LIMIT = 3;
    `,
    "app/actions.ts": `"use server";
      export async function createPost(data: FormData) {}
      export const deletePost = async (id: string) => {};
    `,
    "app/inline.ts": `
      export async function save() { "use server"; }
      export async function load() {}
    `,
  });
  const directive = (name: string) => symbols.find((s) => s.name === name)?.directive;
  assert.equal(directive("Counter"), "use client");
  assert.equal(directive("useCount"), "use client");
  assert.equal(directive("createPost"), "use server");
  assert.equal(directive("deletePost"), "use server");
  assert.equal(directive("save"), "use server");
  assert.equal(directive("load"), undefined);
});

// -- Stores --

test("Zustand, Jotai and Redux Toolkit stores, read by components and hooks", () => {
  const { symbols, edges } = indexFiles({
    "src/stores.ts": `
      import { create } from "zustand";
      import { atom } from "jotai";
      import { createSlice } from "@reduxjs/toolkit";
      export const useBearStore = create<{ bears: number }>()((set) => ({ bears: 0 }));
      export const countAtom = atom(0);
      export const doubledAtom = atom((get) => get(countAtom) * 2);
      export const counterSlice = createSlice({ name: "counter", initialState: 0, reducers: {} });
    `,
    "src/Bears.tsx": `
      import { useAtom } from "jotai";
      import { useBearStore, countAtom, counterSlice } from "./stores";
      export function Bears() {
        const bears = useBearStore((s) => s.bears);
        const [count] = useAtom(countAtom);
        return <button onClick={() => counterSlice.actions}>{bears}{count}</button>;
      }
      export function useReset() { return useBearStore.getState(); }
    `,
  });
  for (const name of ["useBearStore", "countAtom", "doubledAtom", "counterSlice"]) {
    assert.equal(roleOf(symbols, name), "store", name);
  }
  assertEdge(edges, "Bears", "consumes", "useBearStore");
  assertEdge(edges, "Bears", "consumes", "countAtom");
  assertEdge(edges, "Bears", "consumes", "counterSlice");
  assertEdge(edges, "useReset", "consumes", "useBearStore");
  assertEdge(edges, "doubledAtom", "consumes", "countAtom");
  assert.ok(!hasEdge(edges, "Bears", "calls", "useBearStore"));
});

test("store factories need the state library's import", () => {
  const { symbols } = indexFiles({
    "src/x.ts": `
      import { create } from "./factory";
      export const thing = create();
      export const value = atom(1);
    `,
  });
  assert.ok(!symbols.some((s) => s.role === "store"));
});

// -- Labels --

test("kind labels carry roles and directives", async () => {
  const { getSymbolKindLabel } = await import("../src/indexer/symbol-names.js");
  const { buildGraphSearchResults } = await import("../src/shared/graph-search.js");
  assert.equal(getSymbolKindLabel({ kind: "variable", role: "route" }), "route");
  assert.equal(getSymbolKindLabel({ kind: "function", role: "component", directive: "use client" }), "client component");
  assert.equal(getSymbolKindLabel({ kind: "function", directive: "use server" }), "server action");
  assert.equal(getSymbolKindLabel({ kind: "variable", role: "store" }), "store");

  const [result] = buildGraphSearchResults({
    query: "Counter",
    symbolIds: ["Counter"],
    nodes: new Map([["Counter", { name: "Counter", kind: "function", role: "component", directive: "use client" }]]),
    fileIndex: new Map(),
  });
  assert.ok(result?.type === "symbol");
  assert.equal(result.kind, "client component", "search shows the full label");
  assert.equal(result.styleKey, "component", "and colors by role");
});
