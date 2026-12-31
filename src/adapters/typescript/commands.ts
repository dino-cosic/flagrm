/**
 * Default commands of a React or Node project, read from its `package.json`:
 * the project's own scripts first, and otherwise the local binary through its
 * package manager, never one that would download the tool.
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { BuildGap, ProjectContext } from "../../core/adapter.js";
import { detectTestRunner, runnerTestCommands } from "../../core/test-runner.js";
import { isObject } from "../../core/util.js";
import { dependencyNames, type PackageJson, packageJson } from "./detect.js";

type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

const LOCK_FILES: Array<[string, PackageManager]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
];

/** Runs an installed binary and fails when it isn't installed. */
const LOCAL: Record<PackageManager, string> = {
  npm: "npx --no --",
  pnpm: "pnpm exec",
  yarn: "yarn run",
  bun: "bunx --no-install",
};

/** By the nearest lock file from the project up to the config's directory. */
function packageManager(ctx: ProjectContext): PackageManager {
  for (let dir = ctx.root; ; dir = path.dirname(dir)) {
    const found = LOCK_FILES.find(([file]) => fs.existsSync(path.join(dir, file)));
    if (found) return found[1];
    if (path.relative(ctx.config.root, dir) === "" || path.dirname(dir) === dir) return "npm";
  }
}

type Runner = "jest" | "vitest" | "react-scripts";

/** A runner mentioned anywhere in a script. `jest-junit` and `jest.config.js` are not one. */
const MENTIONS: Array<[Runner, RegExp]> = [
  ["jest", /(?<![\w-])jest(?![\w.-])/],
  ["vitest", /(?<![\w-])vitest(?![\w.-])/],
  ["react-scripts", /(?<![\w-])react-scripts\s+test(?![\w-])/],
];

/** A script's words, without their quotes; undefined when it is more than one command. */
function words(script: string): string[] | undefined {
  const out: string[] = [];
  let word: string | undefined;
  let quote = "";
  for (const c of script) {
    if (quote) {
      if (c === quote) quote = "";
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= "";
    } else if (/[&|;<>`\n]/.test(c)) {
      return undefined;
    } else if (/\s/.test(c)) {
      if (word !== undefined) out.push(word);
      word = undefined;
    } else {
      word = (word ?? "") + c;
    }
  }
  if (word !== undefined) out.push(word);
  return out;
}

/** The runner a script is one call of, with its arguments. */
function runnerCall(script: string): { runner: Runner; args: string[] } | undefined {
  const all = words(script);
  if (!all) return undefined;
  let i = 0;
  while (/^(?:cross-env|cross-env-shell|[A-Za-z_]\w*=.*)$/.test(all[i] ?? "")) i++;
  let program = all[i++];
  if (program === "node") {
    while (all[i]?.startsWith("-")) i++;
    program = /(?:^|\/)node_modules\/(?:\.bin\/)?(jest|vitest)(?:\/|$)/.exec(all[i++] ?? "")?.[1] ?? "";
  }
  if (program === "jest" || program === "vitest") return { runner: program, args: all.slice(i) };
  if (program === "react-scripts" && all[i] === "test") return { runner: program, args: all.slice(i + 1) };
  return undefined;
}

/** Vitest subcommands that watch or don't run the tests. */
const VITEST_OTHER = new Set(["watch", "dev", "bench", "list", "related", "init", "typecheck"]);

/**
 * What to add to a script that is one call of `runner` so that it doesn't
 * watch; undefined when its own arguments leave no way to run it.
 */
function scriptFlags(runner: Runner, args: string[]): string[] | undefined {
  // Its own results file and ours can't both be given.
  if (args.some((a) => /^--outputFile(?:[=.]|$)/.test(a))) return undefined;
  if (runner === "react-scripts") return [];
  if (runner === "jest") {
    return args.some((a) => /^--watch(?:All|-all)?(?:=true)?$/.test(a)) ? ["--watch=false", "--watchAll=false"] : [];
  }
  if (VITEST_OTHER.has(args[0])) return undefined;
  return args[0] === "run" || args.includes("--run") ? [] : ["--run"];
}

/** The flags that make `runner` write results, and the file they name. */
function results(ctx: ProjectContext, runner: Runner): { flags: string; testResults: string } {
  const dir = path.join(ctx.config.root, ".flagrm", "test-results", ctx.name);
  if (runner === "vitest") {
    const commands = runnerTestCommands({ kind: "vitest" }, ctx.root, dir);
    return { flags: commands!.test.replace(/^npx vitest run /, ""), testResults: commands!.testResults };
  }
  const commands = runnerTestCommands({ kind: "jest", viaNg: false }, ctx.root, dir)!;
  // `--ci` keeps Jest from writing new snapshots into the tree under review.
  const flags = commands.test.replace(/^npx jest /, "");
  return {
    flags: runner === "jest" ? flags : `--watchAll=false ${flags.replace(/^--ci /, "")}`,
    testResults: commands.testResults,
  };
}

/** The runner to call directly: the one the script mentions, or without a script, the project's. */
function localRunner(root: string, script: string | undefined, pkg: PackageJson): Runner | undefined {
  if (script) {
    const mentioned = MENTIONS.filter(([, pattern]) => pattern.test(script));
    return mentioned.length === 1 ? mentioned[0][0] : undefined;
  }
  if (dependencyNames(pkg).has("react-scripts")) return "react-scripts";
  const kind = detectTestRunner(root).kind;
  return kind === "jest" || kind === "vitest" ? kind : undefined;
}

/** npm's `echo "Error: no test specified" && exit 1`. */
const NO_TEST = /no test specified/;

function testCommand(ctx: ProjectContext, pkg: PackageJson, pm: PackageManager) {
  const script = pkg.scripts?.test;
  if (script && NO_TEST.test(script)) return {};
  const call = script ? runnerCall(script) : undefined;
  const extra = call && scriptFlags(call.runner, call.args);
  if (call && extra) {
    const { flags, testResults } = results(ctx, call.runner);
    // Only npm needs `--` before the script's arguments; the others pass it on to the runner.
    const separator = pm === "npm" ? " --" : "";
    return { test: [`${pm} run test${separator}`, ...extra, flags].join(" "), testResults };
  }
  const runner = call?.runner ?? localRunner(ctx.root, script, pkg);
  if (runner) {
    const { flags, testResults } = results(ctx, runner);
    const subcommand = { jest: "jest", vitest: "vitest run", "react-scripts": "react-scripts test" }[runner];
    return { test: `${LOCAL[pm]} ${subcommand} ${flags}`, testResults };
  }
  return script ? { test: `${pm} run test` } : {};
}

export function typescriptCommands(ctx: ProjectContext): { build?: string; test?: string; testResults?: string } {
  const pkg = packageJson(ctx.root);
  const pm = packageManager(ctx);
  const build = pkg.scripts?.build
    ? `${pm} run build`
    : fs.existsSync(path.join(ctx.root, "tsconfig.json"))
      ? `${LOCAL[pm]} tsc --noEmit`
      : undefined;
  return { ...(build ? { build } : {}), ...testCommand(ctx, pkg, pm) };
}

/** `tsconfig.json` with `references` and no files of its own, as the Vite template writes it. */
function referencesOnly(file: string): boolean {
  const config: unknown = ts.parseConfigFileTextToJson(file, fs.readFileSync(file, "utf8")).config;
  if (!isObject(config) || !Array.isArray(config.references) || config.references.length === 0) return false;
  const { files, include } = config;
  const none = (list: unknown) => Array.isArray(list) && list.length === 0;
  const absent = (list: unknown) => list === undefined || none(list);
  return (none(files) && absent(include)) || (none(include) && absent(files));
}

/** The command and every package script it runs, with their `pre` and `post` scripts. */
function expanded(command: string, scripts: Record<string, string>): string {
  const seen = new Set<string>();
  const out = [command];
  for (const text of out) {
    for (const call of text.matchAll(/(?<![\w-])(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)/g)) {
      for (const name of [`pre${call[1]}`, call[1], `post${call[1]}`]) {
        if (!Object.hasOwn(scripts, name) || seen.has(name)) continue;
        seen.add(name);
        out.push(scripts[name]);
      }
    }
  }
  return out.join("\n");
}

/** Bundlers and transpilers that strip types without checking them. */
const UNCHECKED = /(?<![\w-])(vite|esbuild|tsup|swc|babel)(?![\w-])/;

export function typescriptBuildGaps(command: string | undefined, ctx: ProjectContext): BuildGap[] {
  const tsconfig = path.join(ctx.root, "tsconfig.json");
  if (!command || !fs.existsSync(tsconfig)) return [];
  const all = expanded(command, packageJson(ctx.root).scripts ?? {});
  const solution = referencesOnly(tsconfig);
  const check = solution ? "npx tsc -b" : "npx tsc --noEmit";
  const changed = /\.[cm]?tsx?$/;
  const tsc = all
    .split("\n")
    .flatMap((line) => line.split(/&&|\|\||;/))
    .filter((part) => /\btsc\b/.test(part));
  if (tsc.length === 0) {
    const tool = UNCHECKED.exec(all)?.[1];
    if (!tool) return [];
    const message = `${tool} doesn't type-check, so code that still uses what the removal deleted builds anyway: set \`build\` to \`${check} && ${command}\``;
    return [{ message, changed }];
  }
  // `-b` follows the references, `-p` names a project with files: anything else checks nothing here.
  if (!solution || tsc.some((part) => /\s(?:-b|--build|-p|--project)\b/.test(part))) return [];
  const message =
    "tsconfig.json only references other projects, so `tsc` without `-b` checks no file: set `build` to `npx tsc -b`";
  return [{ message, changed }];
}
