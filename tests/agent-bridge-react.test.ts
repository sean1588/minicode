import assert from "node:assert/strict";
import { test } from "node:test";

import { buildProjectIndex } from "../src/indexer/project-index.js";
import { AgentBridge } from "../src/serve/agent-bridge.js";
import { REACT_FIXTURE_ROOT } from "./react-test-utils.js";

async function bridgeWithFixture(): Promise<AgentBridge> {
  const bridge = new AgentBridge(() => {}, false);
  bridge.setProjectIndexForTesting(await buildProjectIndex(REACT_FIXTURE_ROOT));
  return bridge;
}

test("getGraph sends roles, uses and React edges to the web client", async () => {
  const graph = (await bridgeWithFixture()).getGraph();
  assert.ok(graph);
  const node = (id: string) => graph.nodes.find((n) => n.id === id);

  assert.equal(node("App")?.role, "component");
  assert.equal(node("AuthContext")?.role, "context");
  assert.deepEqual(node("ProfilePage")?.uses, ["useAuth", "useFetch", "useRef"]);
  assert.equal(node("AuthState")?.role, undefined, "plain symbols have no role");
  assert.ok(!("uses" in node("AuthState")!), "plain symbols carry no uses");

  const kinds = new Set<string>(graph.edges.map((e) => e.kind));
  for (const kind of ["renders", "uses", "provides", "consumes"]) {
    assert.ok(kinds.has(kind), `edge kind ${kind}`);
  }
});

test("getSymbols carries roles and getComponentTree answers for MCP", async () => {
  const bridge = await bridgeWithFixture();
  assert.equal(bridge.getSymbols().find((s) => s.qualifiedName === "useFetch")?.role, "hook");
  assert.match((await bridge.getComponentTree("Layout", 1)) ?? "", /^# Component tree of Layout \(depth 1\)/);
  assert.equal(await new AgentBridge(() => {}, false).getComponentTree(), undefined);
});
