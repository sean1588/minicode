import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { buildProjectIndex } from "../src/indexer/project-index.js";
import { AgentBridge } from "../src/serve/agent-bridge.js";
import { createMcpServer } from "../src/serve/mcp-server.js";
import type { ServerMessage } from "../src/serve/types.js";
import { REACT_FIXTURE_ROOT, writeTempProject } from "./test-utils.js";

interface TextResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

/** An MCP client connected in memory to a server over `root`'s index. */
async function connect(root: string, setup?: (bridge: AgentBridge) => void) {
  const bridge = new AgentBridge(() => {}, false);
  bridge.setProjectIndexForTesting(await buildProjectIndex(root));
  setup?.(bridge);
  const events: ServerMessage[] = [];
  const server = createMcpServer(bridge, (event) => events.push(event));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  const call = async (args: Record<string, unknown>): Promise<TextResult> =>
    (await client.callTool({ name: "get_component_tree", arguments: args })) as TextResult;
  return { client, call, events };
}

test("MCP offers get_component_tree only for React projects", async () => {
  const react = await connect(REACT_FIXTURE_ROOT);
  const reactTools = (await react.client.listTools()).tools.map((t) => t.name);
  assert.ok(reactTools.includes("get_component_tree"));

  const plain = await connect(path.resolve(import.meta.dirname, "..", "test-programs", "verify-index"));
  const plainTools = (await plain.client.listTools()).tools.map((t) => t.name);
  assert.ok(plainTools.includes("read_symbol"));
  assert.ok(!plainTools.includes("get_component_tree"));
});

test("MCP get_component_tree flags missing and ambiguous names as errors", async (t) => {
  const { call } = await connect(REACT_FIXTURE_ROOT);
  const missing = await call({ name: "Nope" });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0]!.text, /not found/);

  const root = await writeTempProject(t, {
    "a/Card.tsx": `export function Card() { return <div />; }\n`,
    "b/Card.tsx": `export function Card() { return <span />; }\n`,
  });
  const ambiguous = await (await connect(root)).call({ name: "Card" });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0]!.text, /Card \(component in a\/Card\.tsx:1\)/);
});

test("MCP get_component_tree appends annotations for a named symbol only", async () => {
  const { call, events } = await connect(REACT_FIXTURE_ROOT, (bridge) => {
    assert.ok(bridge.addAnnotation("Layout", "owns the page chrome"));
  });
  const tree = await call({ name: "Layout", depth: 1 });
  assert.equal(tree.isError, undefined);
  assert.match(tree.content[0]!.text, /^# Component tree of Layout/);
  assert.match(tree.content[0]!.text, /\[User annotation: owns the page chrome\]$/);

  const overview = await call({});
  assert.match(overview.content[0]!.text, /^# React overview/);
  assert.ok(!overview.content[0]!.text.includes("User annotation"));

  const start = events.find((e) => e.type === "tool_call_start");
  assert.equal(start?.type === "tool_call_start" ? start.symbol : undefined, "Layout", "the graph highlights the symbol");
});
