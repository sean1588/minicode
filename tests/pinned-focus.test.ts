import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { buildProjectIndex } from "../src/indexer/project-index.js";
import { AgentBridge } from "../src/serve/agent-bridge.js";
import { createTestAgentConfig } from "./test-utils.js";

async function setup(t: TestContext, dynamic = false) {
  const root = await mkdtemp(path.join(tmpdir(), "minicode-focus-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["alpha", "beta", "zebra"]) {
    await writeFile(path.join(root, `${name}.ts`), `export function ${name}() {}`);
  }
  const index = await buildProjectIndex(root);
  const maps = t.mock.method(index, "getCodeMap");
  const prompts: string[][] = [];
  const bridge = new AgentBridge(() => {}, false);
  bridge["config"] = createTestAgentConfig(root);
  if (dynamic) bridge["config"].enableDynamicPrompt = true;
  bridge["projectIndex"] = index;
  bridge["installToolRegistry"](index);
  bridge["modelClient"] = {
    async chat({ system }) {
      prompts.push(system.match(/(?:alpha|beta|zebra)\.ts/g) ?? []);
      const read = dynamic && prompts.length === 1;
      return {
        text: read ? "" : "done",
        toolCalls: read ? [{ id: "read", name: "read_symbol", input: { name: "beta" } }] : [],
        stopReason: read ? "tool_use" : "end_turn",
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  };
  bridge["agent"] = bridge["createAgent"]();
  return { bridge, prompts, maps };
}

test("web pins update a cached agent prompt only when the selection changes", async (t) => {
  const { bridge, prompts, maps } = await setup(t);
  const session = bridge.getCurrentSessionId();
  await bridge.runTurn("start");
  assert.equal(bridge.pinSymbol("zebra"), true);
  await bridge.runTurn("focus");
  assert.deepEqual(prompts[1], ["zebra.ts", "alpha.ts", "beta.ts"]);
  assert.equal(bridge.pinSymbol("zebra"), true);
  await bridge.runTurn("continue");
  assert.equal(maps.mock.callCount(), 2);
  assert.equal(bridge.unpinSymbol("zebra"), true);
  await bridge.runTurn("resume");
  assert.deepEqual(prompts[3], ["alpha.ts", "beta.ts", "zebra.ts"]);
  assert.equal(bridge.getCurrentSessionId(), session);
});

test("dynamic prompts combine web pins with symbols from tool calls", async (t) => {
  const { bridge, prompts } = await setup(t, true);
  assert.equal(bridge.pinSymbol("zebra"), true);
  await bridge.runTurn("inspect");
  assert.deepEqual(prompts[0], ["zebra.ts", "alpha.ts", "beta.ts"]);
  assert.deepEqual(prompts[1], ["beta.ts", "zebra.ts", "alpha.ts"]);
  assert.deepEqual(bridge.getPinnedSymbols(), ["zebra"]);
  bridge.unpinSymbol("zebra");
  await bridge.runTurn("continue");
  assert.deepEqual(prompts[2], ["beta.ts", "alpha.ts", "zebra.ts"]);
});
