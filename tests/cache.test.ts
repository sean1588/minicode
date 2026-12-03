import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  computeFileHashes,
  getWorkspaceCacheDir,
  loadIndex,
  saveIndex,
} from "../src/indexer/cache.js";
import { buildProjectIndex } from "../src/indexer/project-index.js";

test("saveIndex and loadIndex round-trip", async () => {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "minicode-cache-"));
  const samplePath = path.join(workspaceRoot, "sample.ts");
  const content = `export function greet(name: string): string {
  return \`Hello, \${name}\`;
}
`;
  await writeFile(samplePath, content, "utf8");

  const index = await buildProjectIndex(workspaceRoot);
  const fileHashes = await computeFileHashes(workspaceRoot);
  const cacheDir = getWorkspaceCacheDir(workspaceRoot);

  await saveIndex(index, cacheDir, fileHashes);
  const loaded = await loadIndex(cacheDir, fileHashes);

  assert.ok(loaded, "should load from cache");
  assert.equal(loaded!.getSymbol("greet")?.qualifiedName, "greet");
  assert.ok(loaded!.getCodeMap().text.includes("greet"));
});

test("loadIndex returns null when file hashes differ", async () => {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "minicode-cache2-"));
  const samplePath = path.join(workspaceRoot, "sample.ts");
  await writeFile(
    samplePath,
    "export function a(): void {}",
    "utf8",
  );

  const index = await buildProjectIndex(workspaceRoot);
  const fileHashes = await computeFileHashes(workspaceRoot);
  const cacheDir = getWorkspaceCacheDir(workspaceRoot);
  await saveIndex(index, cacheDir, fileHashes);

  await writeFile(
    samplePath,
    "export function b(): void {}",
    "utf8",
  );
  const newHashes = await computeFileHashes(workspaceRoot);
  const loaded = await loadIndex(cacheDir, newHashes);

  assert.equal(loaded, null, "should invalidate cache when file changes");
});

test("cache round-trips framework roles and rejects older cache versions", async (t) => {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "minicode-cache-react-"));
  const cacheDir = getWorkspaceCacheDir(workspaceRoot);
  t.after(async () => {
    await rm(workspaceRoot, { recursive: true, force: true });
    await rm(cacheDir, { recursive: true, force: true });
  });
  await writeFile(
    path.join(workspaceRoot, "App.tsx"),
    "function useCount() { return 1; }\nexport function App() { useCount(); return <div />; }\n",
    "utf8",
  );

  const index = await buildProjectIndex(workspaceRoot);
  const fileHashes = await computeFileHashes(workspaceRoot);
  await saveIndex(index, cacheDir, fileHashes);

  const loaded = await loadIndex(cacheDir, fileHashes);
  assert.ok(loaded);
  const app = loaded.getSymbol("App");
  assert.equal(app?.role, "component");
  assert.deepEqual(app?.uses, ["useCount"]);
  assert.ok(loaded.dependencyEdges.some((e) => e.from === "App" && e.kind === "uses" && e.to === "useCount"));

  // A cache written before roles existed must be rebuilt, not reused.
  const cachePath = path.join(cacheDir, "index.json");
  const payload = JSON.parse(await readFile(cachePath, "utf8")) as { version: number };
  payload.version = 1;
  await writeFile(cachePath, JSON.stringify(payload), "utf8");
  assert.equal(await loadIndex(cacheDir, fileHashes), null);
});
