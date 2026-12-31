import { angularAdapter } from "../adapters/angular/index.js";
import { dotnetAdapter } from "../adapters/dotnet/index.js";
import { genericAdapter } from "../adapters/generic/index.js";
import { goAdapter } from "../adapters/go/index.js";
import { javaAdapter } from "../adapters/java/index.js";
import { pythonAdapter } from "../adapters/python/index.js";
import { typescriptAdapter } from "../adapters/typescript/index.js";
import type { Adapter, ProjectContext, Workspace } from "./adapter.js";
import type { AdapterId, ProjectConfig, ToolConfig } from "./config.js";
import { cachedTextReader, type ReadText } from "./file-text.js";
import { listProjectFiles } from "./scan.js";

const ADAPTERS: Record<AdapterId, Adapter> = {
  angular: angularAdapter,
  dotnet: dotnetAdapter,
  typescript: typescriptAdapter,
  go: goAdapter,
  java: javaAdapter,
  python: pythonAdapter,
  generic: genericAdapter,
};

export function getAdapter(id: AdapterId): Adapter {
  return ADAPTERS[id];
}

export function createProjectContext(
  project: ProjectConfig,
  config: ToolConfig,
  text: ReadText = cachedTextReader(),
): ProjectContext {
  const adapter = getAdapter(project.adapter);
  return {
    name: project.name,
    root: project.path,
    project,
    config,
    files: listProjectFiles(project.path, project.globs ?? adapter.defaultGlobs, config, adapter.ignoreGlobs),
    text,
  };
}

/** Every configured project paired with its adapter, in config order. Throws on an unavailable adapter. */
export function resolveProjects(config: ToolConfig): Workspace {
  // One cache for all projects: overlapping projects read a shared file once.
  const text = cachedTextReader();
  return config.projects.map((project) => ({
    adapter: getAdapter(project.adapter),
    ctx: createProjectContext(project, config, text),
  }));
}
