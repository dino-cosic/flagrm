/** Which `package.json` directories are React or Node projects, for `flagrm init`. */

import fs from "node:fs";
import path from "node:path";
import type { DetectInput, FoundProject } from "../../core/adapter.js";
import { topmost } from "../../core/detect-markers.js";
import { readJson } from "../../core/util.js";

/** A `package.json` that depends on one of these is an application, not only tooling. */
const FRAMEWORKS = ["react", "next", "express", "fastify", "koa", "@nestjs/core"];

export interface PackageJson {
  scripts?: Record<string, string>;
  workspaces?: unknown;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

export function packageJson(dir: string): PackageJson {
  return readJson<PackageJson>(path.join(dir, "package.json")) ?? {};
}

export function dependencyNames(pkg: PackageJson): Set<string> {
  return new Set(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies }));
}

/**
 * Directories with TypeScript or JavaScript settings, a workspace or a known
 * framework. What the Angular adapter covers is left to it, and so is an
 * Angular project without `angular.json` (Nx): its templates would never be
 * scanned here, and a leftover in one would pass.
 */
export function detectTypeScriptProjects({ cwd, find, claimed }: DetectInput): FoundProject[] {
  const angular = claimed.filter((p) => p.adapter === "angular").map((p) => p.path);
  const covered = (dir: string) => angular.some((a) => a === "." || dir === a || dir.startsWith(`${a}/`));
  const contains = (dir: string) => angular.some((a) => dir === "." || a.startsWith(`${dir}/`));
  const counts = (dir: string) => {
    if (covered(dir)) return false;
    const abs = path.join(cwd, dir);
    const has = (file: string) => fs.existsSync(path.join(abs, file));
    const pkg = packageJson(abs);
    const names = dependencyNames(pkg);
    if (names.has("@angular/core")) return false;
    const workspace = Boolean(pkg.workspaces) || has("pnpm-workspace.yaml");
    // A workspace with an Angular app in it is looked at member by member.
    if (workspace && contains(dir)) return false;
    return workspace || has("tsconfig.json") || has("jsconfig.json") || FRAMEWORKS.some((name) => names.has(name));
  };
  const markers = find("**/package.json").filter((marker) => counts(path.posix.dirname(marker)));
  return topmost(markers).map((marker) => ({ path: path.posix.dirname(marker), marker }));
}
