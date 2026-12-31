/** What discovery and flow both need of a project's sources, worked out once for the two of them. */

import path from "node:path";
import ts from "typescript";
import type { ProjectContext } from "../../core/adapter.js";
import { memo } from "../../core/memo.js";
import { isTestPath } from "../../core/scan.js";
import { type FlagReadNode, flagReadNodes } from "./flag-objects.js";
import { projectModules } from "./modules.js";
import { SOURCE_FILE } from "./unused.js";
import { flagCalls } from "./wrappers.js";

export const analysis = memo((ctx: ProjectContext) => {
  const { methods } = ctx.project;
  const sources = new Map<string, string>();
  for (const file of ctx.files) {
    const text = SOURCE_FILE.test(file) ? ctx.text(file) : undefined;
    if (text !== undefined) sources.set(file, text);
  }
  const parsed = new Map<string, ts.SourceFile>();
  const parse = (file: string): ts.SourceFile => {
    let sf = parsed.get(file);
    if (!sf) parsed.set(file, (sf = ts.createSourceFile(file, sources.get(file) ?? "", ts.ScriptTarget.Latest, true)));
    return sf;
  };
  const tests = new Map<string, boolean>();
  const isTest = (file: string): boolean => {
    let found = tests.get(file);
    if (found === undefined) tests.set(file, (found = isTestPath(path.relative(ctx.root, file))));
    return found;
  };
  const calls = flagCalls(sources, methods, projectModules(ctx), parse, isTest);
  const found = new Map<string, FlagReadNode[]>();
  /** The flag object reads of `file`; only a text that can hold one is parsed. */
  const reads = (file: string): FlagReadNode[] => {
    let out = found.get(file);
    if (out) return out;
    const text = sources.get(file) ?? "";
    const can = methods.some((m) => text.includes(m)) || text.includes("withLDConsumer") || calls.mentions(text);
    out = can ? flagReadNodes(parse(file), methods, (call) => calls.of(call, file)) : [];
    found.set(file, out);
    return out;
  };
  return { sources, parse, isTest, reads };
});
