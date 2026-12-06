import path from "node:path";

import {
  ToolRegistry,
  createReadFileTool,
  createWriteFileTool,
  createEditFileTool,
  createSearchTool,
  createListFilesTool,
  createRunCommandTool,
} from "@sean.holung/minicode-sdk";
import type { AgentConfig, ToolDefinition } from "@sean.holung/minicode-sdk";
import type { ProjectIndex } from "../indexer/types.js";
import { createFindReferencesTool } from "./find-references.js";
import { createGetDependenciesTool } from "./get-dependencies.js";
import { createReadSymbolTool } from "./read-symbol.js";
import { createFindPathTool } from "./find-path.js";
import { createSearchCodeMapTool } from "./search-code-map.js";
import { hasReactStructure } from "../shared/react-graph.js";
import { createGetComponentTreeTool } from "./get-component-tree.js";
import { buildPostEditDiagnostic } from "./post-edit-diagnostics.js";

export { ToolRegistry };

async function reindexBestEffort(
  projectIndex: ProjectIndex,
  relPath: string,
  content: string,
): Promise<void> {
  try {
    await projectIndex.reindexFile(relPath, content);
  } catch {
    // Best effort only: the file mutation already succeeded.
  }
}

/**
 * Create a ToolRegistry with the SDK's core tools plus indexer-specific tools
 * when a ProjectIndex is available.
 *
 * Set `MINICODE_TOOL_PROFILE=file-search-only` (or pass it via the env to a
 * benchmark run) to omit the graph-aware tools (`read_symbol`,
 * `find_references`, `get_dependencies`, `find_path`, `search_code_map`,
 * and `get_component_tree` in React projects).
 * The code map remains in the system prompt — only the interactive tools
 * are gated. This is the right shape for an `all-tools` vs.
 * `file-search-only` ablation per `benchmarks/STRATEGY.md`.
 */
export function createToolRegistry(
  config: AgentConfig,
  projectIndex?: ProjectIndex,
): ToolRegistry {
  const hooks = projectIndex
    ? {
        afterWrite: (relPath: string, content: string) =>
          reindexBestEffort(projectIndex, relPath, content),
        afterEdit: async (
          absPath: string,
          content: string,
        ): Promise<string | undefined> => {
          const relPath = path.relative(config.workspaceRoot, absPath);
          await reindexBestEffort(projectIndex, relPath, content);
          return await buildPostEditDiagnostic(absPath, config.workspaceRoot);
        },
        afterCommand: async () => {
          await projectIndex.refreshFromWorkspace();
        },
      }
    : undefined;

  const tools: ToolDefinition[] = [
    createReadFileTool(config),
    createWriteFileTool(config, hooks ? { afterWrite: hooks.afterWrite } : undefined),
    createEditFileTool(config, hooks ? { afterEdit: hooks.afterEdit } : undefined),
    createSearchTool(config),
    createListFilesTool(config),
    createRunCommandTool(config, hooks ? { afterCommand: hooks.afterCommand } : undefined),
  ];

  const includeGraphTools =
    projectIndex !== undefined &&
    process.env.MINICODE_TOOL_PROFILE !== "file-search-only";

  if (includeGraphTools && projectIndex) {
    // Right after read_file, so models see the structural tools first.
    tools.splice(
      1,
      0,
      createReadSymbolTool(config, projectIndex),
      createFindReferencesTool(projectIndex),
      createGetDependenciesTool(projectIndex),
      createFindPathTool(projectIndex),
      createSearchCodeMapTool(projectIndex),
      // React-only tool, registered when the startup index holds React
      // symbols so other projects don't pay for its schema. A project that
      // gains its first component mid-session gets the tool next session.
      ...(hasReactStructure(projectIndex.symbols.values()) ? [createGetComponentTreeTool(projectIndex)] : []),
    );
  }

  return new ToolRegistry(tools);
}

/** Names of a registry's structural (graph-aware) tools; see ToolTraits. */
export function getStructuralToolNames(registry: ToolRegistry): Set<string> {
  return new Set(registry.getDefinitions().filter((tool) => tool.traits?.structural).map((tool) => tool.name));
}
