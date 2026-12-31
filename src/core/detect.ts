/**
 * Which projects a repository has, for `flagrm init` to seed flagrm.config.yaml:
 * each adapter's `detect`, in the order of `ADAPTER_IDS`. Shallow on purpose: it
 * only saves the user from editing a template, and they check the result.
 */

import path from "node:path";
import { globSync } from "tinyglobby";
import { ADAPTER_IDS, type AdapterId } from "./config.js";
import { getAdapter } from "./registry.js";
import type { TestRunner } from "./test-runner.js";

export interface DetectedProject {
  name: string;
  adapter: AdapterId;
  /** Project directory relative to the repository, `.` for the root. */
  path: string;
  /** The file that marked the project, relative to the repository. */
  marker: string;
  /** The test runner an Angular workspace uses, for the commented test command `init` writes. */
  testRunner?: TestRunner;
}

const IGNORE = ["**/node_modules/**", "**/.git/**", "**/bin/**", "**/obj/**", "**/dist/**"];

export function detectProjects(cwd: string): DetectedProject[] {
  const find = (pattern: string) => globSync(pattern, { expandDirectories: false, cwd, deep: 3, ignore: IGNORE });
  const found: Array<Omit<DetectedProject, "name">> = [];
  for (const adapter of ADAPTER_IDS) {
    const projects = getAdapter(adapter).detect?.({ cwd, find, claimed: found }) ?? [];
    found.push(...projects.map((p) => ({ adapter, ...p })));
  }

  const names = new Set<string>();
  return found.map((p) => {
    const base = projectName(path.basename(p.path === "." ? cwd : p.path)) || p.adapter;
    let name = names.has(base) ? `${base}-${p.adapter}` : base;
    for (let i = 2; names.has(name); i++) name = `${base}-${p.adapter}-${i}`;
    names.add(name);
    return { name, ...p };
  });
}

/** A directory name as a valid project name (see PROJECT_NAME in config.ts): `my app` → `my-app`, `_legacy` → `legacy`. */
function projectName(dir: string): string {
  return dir.replace(/[^\w.-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "");
}
