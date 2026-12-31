/**
 * How a project's non-relative import specifiers are read: a path alias of a
 * `tsconfig.json`/`jsconfig.json`, a base URL or a package of the workspace
 * name the project's own code; any other is a dependency.
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { ProjectContext } from "../../core/adapter.js";
import { isObject, readJson } from "../../core/util.js";

export interface Modules {
  /** Whether `from` may name a file of the project that only its export name can tell apart. */
  isOwn(from: string): boolean;
  /** Directories a specifier can be read from directly (`baseUrl`). */
  baseDirs: string[];
}

const CONFIG_FILE = /^(?:ts|js)config[\w.-]*\.json$/;
/** Prefixes no published package can have: bundler aliases and `package.json` subpath imports. */
const ALIAS_PREFIX = /^(?:@\/|~|#)/;

export function projectModules(ctx: ProjectContext): Modules {
  const configs = new Set(ctx.files.filter((file) => CONFIG_FILE.test(path.basename(file))));
  // A monorepo's shared settings often lie beside flagrm.config.yaml, above the project.
  for (const name of fs.readdirSync(ctx.config.root)) {
    if (CONFIG_FILE.test(name)) configs.add(path.join(ctx.config.root, name));
  }
  const patterns: Array<[string, string]> = [];
  const baseDirs: string[] = [];
  for (const file of configs) {
    const text = ctx.text(file);
    const parsed: unknown = text === undefined ? undefined : ts.parseConfigFileTextToJson(file, text).config;
    const options = isObject(parsed) && isObject(parsed.compilerOptions) ? parsed.compilerOptions : {};
    if (typeof options.baseUrl === "string") baseDirs.push(path.resolve(path.dirname(file), options.baseUrl));
    for (const pattern of Object.keys(isObject(options.paths) ? options.paths : {})) {
      // `*` alone would make every dependency an alias.
      if (pattern === "*") continue;
      const star = pattern.indexOf("*");
      patterns.push(star === -1 ? [pattern, ""] : [pattern.slice(0, star), pattern.slice(star + 1)]);
    }
  }
  const packages = ctx.files
    .filter((file) => path.basename(file) === "package.json")
    .map((file) => readJson<{ name?: unknown }>(file)?.name)
    .filter((name): name is string => typeof name === "string");
  const isOwn = (from: string) =>
    ALIAS_PREFIX.test(from) ||
    patterns.some(([prefix, suffix]) => from.startsWith(prefix) && from.endsWith(suffix)) ||
    packages.some((name) => from === name || from.startsWith(`${name}/`));
  return { isOwn, baseDirs };
}
