import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

import type { AgentConfig } from "@sean.holung/minicode-sdk";

import type { DependencyEdge } from "../src/indexer/types.js";

export const REACT_FIXTURE_ROOT = path.resolve(
  import.meta.dirname,
  "..",
  "test-programs",
  "verify-index-react",
);

/** Write `files` into a fresh temp directory that is removed after the test. */
export async function writeTempProject(
  t: TestContext,
  files: Record<string, string>,
): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "minicode-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(root, relPath);
    await mkdir(path.dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, "utf8");
  }
  return root;
}

export function hasEdge(edges: DependencyEdge[], from: string, kind: string, to: string): boolean {
  return edges.some((e) => e.from === from && e.kind === kind && e.to === to);
}

export function assertEdge(edges: DependencyEdge[], from: string, kind: string, to: string): void {
  assert.ok(hasEdge(edges, from, kind, to), `expected edge ${from} -${kind}-> ${to}`);
}

export function createTestAgentConfig(workspaceRoot: string): AgentConfig {
  return {
    modelProvider: "anthropic",
    model: "test-model",
    maxSteps: 10,
    maxTokens: 1024,
    modelTimeoutSeconds: 60,
    maxContextTokens: 16_000,
    workspaceRoot,
    commandTimeoutMs: 2_000,
    maxFileSizeBytes: 1_000_000,
    commandDenylist: [],
    confirmDestructive: false,
    keepRecentMessages: 10,
    loopDetectionWindow: 6,
    maxToolOutputChars: 15_000,
    openAiBaseUrl: "http://localhost:1234/v1",
  };
}
