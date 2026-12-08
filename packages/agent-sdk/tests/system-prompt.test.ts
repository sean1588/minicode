import assert from "node:assert/strict";
import { test } from "node:test";

import { buildSystemPrompt } from "../src/prompt/system-prompt.js";
import { createTestAgentConfig } from "./test-utils.js";

test("system prompt includes identity and workspace context", () => {
  const config = createTestAgentConfig("/tmp/myproject");
  const prompt = buildSystemPrompt({ config, tools: [] });

  assert.ok(prompt.includes("[Identity]"));
  assert.ok(prompt.includes("coding agent"));
  assert.ok(prompt.includes("[Workspace Context]"));
  assert.ok(prompt.includes("/tmp/myproject"));
});

test("system prompt includes tool descriptions", () => {
  const config = createTestAgentConfig("/tmp");
  const tools = [
    {
      name: "read_file",
      description: "Read a file",
      input_schema: { type: "object", properties: {} },
    },
  ];

  const prompt = buildSystemPrompt({ config, tools });
  assert.ok(prompt.includes("read_file: Read a file"));
});

test("system prompt includes code map when provided", () => {
  const config = createTestAgentConfig("/tmp");
  const codeMap = {
    text: "# Code Map\n- FooClass\n- BarFunction",
    shownCount: 2,
    totalCount: 2,
  };

  const prompt = buildSystemPrompt({ config, tools: [], codeMap });
  assert.ok(prompt.includes("[Project Code Map]"));
  assert.ok(prompt.includes("FooClass"));
  assert.ok(prompt.includes("BarFunction"));
});

test("system prompt shows truncation hint when code map is partial", () => {
  const config = createTestAgentConfig("/tmp");
  const codeMap = {
    text: "# Code Map\n- FooClass",
    shownCount: 1,
    totalCount: 100,
  };

  const prompt = buildSystemPrompt({ config, tools: [], codeMap });
  assert.ok(prompt.includes("Showing 1 of 100 symbols"));
});

test("system prompt omits code map when not provided", () => {
  const config = createTestAgentConfig("/tmp");
  const prompt = buildSystemPrompt({ config, tools: [] });
  assert.ok(!prompt.includes("[Project Code Map]"));
});

test("system prompt includes safety rules", () => {
  const config = createTestAgentConfig("/tmp");
  const prompt = buildSystemPrompt({ config, tools: [] });
  assert.ok(prompt.includes("[Safety Rules]"));
  assert.ok(prompt.includes("Never modify files outside the workspace"));
});

test("iteration discipline matches investigation depth to task type", () => {
  // Reframed after CCBench showed the prior "Target: gather context in
  // 3-5 read/search calls, then answer or edit" target was driving
  // premature completion on tasks that genuinely require iterate-test-fix
  // cycles. The anti-looping rules above are kept — those are universal
  // good advice — but the hard call-count target was harmful for any
  // task that involves a test suite.
  const config = createTestAgentConfig("/tmp");
  const prompt = buildSystemPrompt({ config, tools: [] });
  assert.match(
    prompt,
    /Match investigation depth to task type/,
    "should frame iteration depth by task type instead of a fixed call-count target",
  );
  assert.match(
    prompt,
    /iterate-test-fix cycles/,
    "should set the expectation that iterative tasks involve multiple test runs",
  );
  assert.doesNotMatch(
    prompt,
    /Target:?\s*gather context in 3.5/i,
    "the harmful '3-5 calls then answer' target should be removed",
  );
});

test("system prompt nudges test verification before declaring complete", () => {
  // Mechanism-grounded nudge added after the 2026-05-13 CCBench
  // investigation showed gemini-3-flash's dominant failure mode was
  // declaring "I have implemented..." without running tests, OR
  // running tests but misreading huge/repetitive output as success.
  const config = createTestAgentConfig("/tmp");
  const prompt = buildSystemPrompt({ config, tools: [] });
  assert.ok(
    /run the tests before declaring complete/i.test(prompt),
    "should instruct the model to run tests before declaring complete",
  );
  assert.ok(
    /explicit success signal/i.test(prompt),
    "should warn that non-error output is not the same as test pass",
  );
  assert.ok(
    /agent-level truncation marker/i.test(prompt),
    "should warn that truncated output may hide failure signals",
  );
});

test("system prompt includes specialized tool guidance when present", () => {
  const config = createTestAgentConfig("/tmp");
  const tools = [
    {
      name: "read_symbol",
      description: "Read a symbol",
      input_schema: { type: "object", properties: {} },
    },
    {
      name: "find_references",
      description: "Find references",
      input_schema: { type: "object", properties: {} },
    },
  ];

  const prompt = buildSystemPrompt({ config, tools });
  assert.ok(prompt.includes("PREFER read_symbol"));
  assert.ok(prompt.includes("find_references"));
});

test("system prompt mentions get_component_tree only when the tool is present", () => {
  const config = createTestAgentConfig("/tmp");
  const tool = (name: string) => ({
    name,
    description: name,
    input_schema: { type: "object", properties: {} },
  });

  const withTree = buildSystemPrompt({ config, tools: [tool("read_symbol"), tool("get_component_tree")] });
  assert.ok(withTree.includes("use get_component_tree"));

  const without = buildSystemPrompt({ config, tools: [tool("read_symbol")] });
  assert.ok(!without.includes("get_component_tree"));
});
