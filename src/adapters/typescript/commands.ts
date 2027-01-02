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

/** A word without its quotes, and where it stands in the script. */
interface Word {
  text: string;
  from: number;
  to: number;
}

/** One command of a script, and what joins it to the next one (`&&`, `|`, `>`). */
interface Segment {
  words: Word[];
  joiner?: string;
}

function segments(script: string): Segment[] {
  const out: Segment[] = [{ words: [] }];
  let word: Word | undefined;
  let quote = "";
  const end = (to: number) => {
    if (word) out[out.length - 1].words.push({ ...word, to });
    word = undefined;
  };
  for (let i = 0; i < script.length; i++) {
    const c = script[i];
    if (quote) {
      if (c === quote) quote = "";
      else (word as Word).text += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= { text: "", from: i, to: i };
    } else if (/[&|;<>`\n]/.test(c)) {
      end(i);
      const joiner = /[&|;<>`\n]+/y;
      joiner.lastIndex = i;
      const found = (joiner.exec(script) as RegExpExecArray)[0];
      out[out.length - 1].joiner = found;
      out.push({ words: [] });
      i += found.length - 1;
    } else if (/\s/.test(c)) end(i);
    else {
      word ??= { text: "", from: i, to: i };
      word.text += c;
    }
  }
  end(script.length);
  return out;
}

interface RunnerCall {
  runner: Runner;
  args: Word[];
  /** Something before the runner sets up its environment, so it can't be called without it. */
  env: boolean;
}

/** Options of `npx` and `bunx` that don't change what runs. */
const LAUNCHER_OPTIONS = new Set(["--no", "--no-install", "-y", "--yes", "--bun", "--"]);

/** The runner a command calls, directly or through launchers that hand it every argument. */
function runnerCall(words: Word[], scripts: Record<string, string>): RunnerCall | undefined {
  const all = words.map((w) => w.text);
  let i = 0;
  let env = false;
  const options = (known: (word: string) => boolean) => {
    while (all[i] !== undefined && known(all[i])) i++;
  };
  for (;;) {
    const word = all[i] ?? "";
    if (/^(?:cross-env|cross-env-shell|[A-Za-z_]\w*=.*)$/.test(word)) {
      env = true;
      i++;
    } else if (word === "npx" || word === "bunx" || (word === "bun" && all[i + 1] === "x")) {
      i += word === "bun" ? 2 : 1;
      options((w) => LAUNCHER_OPTIONS.has(w));
    } else if (word === "pnpm" || word === "yarn" || word === "bun") {
      i++;
      if (all[i] === "exec" && word !== "bun") i++;
      else {
        if (all[i] === "run") i++;
        // A package script of that name runs instead of the binary.
        if (Object.hasOwn(scripts, all[i] ?? "")) return undefined;
      }
      options((w) => w === "--");
    } else if (word === "nyc" || word === "c8") {
      i++;
      options((w) => w.startsWith("-"));
    } else if (word === "dotenv") {
      // Without `--`, dotenv reads the options that follow as its own.
      const dashes = all.indexOf("--", i);
      if (dashes === -1) return undefined;
      env = true;
      i = dashes + 1;
    } else break;
  }
  let program = all[i++]?.replace(/^(?:\.\/)?node_modules\/\.bin\//, "");
  if (program === "node") {
    env = true;
    options((w) => w.startsWith("-"));
    program = /(?:^|\/)node_modules\/(?:\.bin\/)?(jest|vitest)(?:\/|$)/.exec(all[i++] ?? "")?.[1] ?? "";
  }
  if (program === "jest" || program === "vitest") return { runner: program, args: words.slice(i), env };
  if (program === "react-scripts" && all[i] === "test") return { runner: program, args: words.slice(i + 1), env };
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
    return args.some((a) => /^--watch(?:-?[Aa]ll)?(?:=true)?$/.test(a)) ? ["--watch=false", "--watchAll=false"] : [];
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

/** Commands that name a runner without running it. */
const NAMES_ONLY = new Set("rm rimraf del del-cli mkdir mkdirp cp shx echo eslint prettier tsc biome".split(" "));
/** Commands that change what the later ones run in. */
const CHANGES_SHELL = new Set(["cd", "pushd", "export", "set", "source", "."]);

const WATCH = /^--(?:run|watch(?:-?[Aa]ll)?)(?:=.*)?$/;
const OUTPUT_FILE = /^--outputFile(?:[=.]|$)/;

/**
 * The runner's own arguments as the script writes them, without the ones that
 * make it watch or name a results file; undefined when they can't be moved into
 * a command that has ours after them.
 */
function keptArguments(script: string, { runner, args }: RunnerCall, joiner = ""): string[] | undefined {
  let rest = args;
  // The `2` of `2>&1`.
  const last = rest[rest.length - 1];
  if (/^[<>]/.test(joiner) && last && /^\d$/.test(last.text) && script[last.to] === joiner[0]) rest = rest.slice(0, -1);
  if (rest.some((a) => a.text === "--" || a.text.startsWith("#"))) return undefined;
  if (runner === "vitest") {
    if (/^(?:run|watch|dev)$/.test(rest[0]?.text ?? "")) rest = rest.slice(1);
    else if (VITEST_OTHER.has(rest[0]?.text)) return undefined;
  }
  const out: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const { text, from, to } = rest[i];
    const value = rest[i + 1]?.text;
    // Their value can also be the next word.
    if (WATCH.test(text)) i += value === "true" || value === "false" ? 1 : 0;
    else if (OUTPUT_FILE.test(text)) i += text.includes("=") || value?.startsWith("-") ? 0 : 1;
    else out.push(script.slice(from, to));
  }
  return out;
}

/**
 * The test command for a script that mentions `runner` but is more than a call
 * of it with its usual flags: the runner with its own arguments, the script
 * with our flags behind its last command, or else the script as it is, so that
 * no option or environment is lost without a word.
 */
function indirectTestCommand(ctx: ProjectContext, pkg: PackageJson, pm: PackageManager, runner: Runner) {
  const script = pkg.scripts?.test as string;
  const asIs = { test: `${pm} run test` };
  const all = segments(script);
  const pattern = MENTIONS.find(([name]) => name === runner)?.[1] as RegExp;
  const runs = all.flatMap((segment, at) => {
    const { words } = segment;
    const named = !NAMES_ONLY.has(words[0]?.text) && pattern.test(words.map((w) => w.text).join(" "));
    return named ? [{ ...segment, at, call: runnerCall(words, pkg.scripts ?? {}) }] : [];
  });
  const { flags, testResults } = results(ctx, runner);
  const local = (kept: string[]) => {
    const subcommand = { jest: "jest", vitest: "vitest run", "react-scripts": "react-scripts test" }[runner];
    return { test: [LOCAL[pm], subcommand, ...kept, flags].join(" "), testResults };
  };
  const read = runs.map((run) => run.call && keptArguments(script, run.call, run.joiner));
  const changed = all.slice(0, runs[0]?.at ?? 0).some((s) => CHANGES_SHELL.has(s.words[0]?.text));
  if (changed) return asIs;
  // Nothing to lose: every call is the bare runner.
  if (runs.every((run, i) => run.call && !run.call.env && read[i]?.length === 0)) return local([]);
  const [run, ...others] = runs;
  if (others.length > 0 || !run.call) return asIs;
  const { call, at } = run;
  const extra = scriptFlags(
    runner,
    call.args.map((a) => a.text),
  );
  if (!call.env) return read[0] ? local(read[0]) : asIs;
  // The script's last command takes the arguments given to the script.
  const appends = at === all.length - 1 && all.slice(0, at).every((s) => s.joiner === "&&");
  if (!appends || !extra) return asIs;
  const separator = pm === "npm" ? " --" : "";
  return { test: [`${pm} run test${separator}`, ...extra, flags].join(" "), testResults };
}

function testCommand(ctx: ProjectContext, pkg: PackageJson, pm: PackageManager) {
  const script = pkg.scripts?.test;
  if (script && NO_TEST.test(script)) return {};
  if (!script) {
    const runner = localRunner(ctx.root, script, pkg);
    if (!runner) return {};
    const { flags, testResults } = results(ctx, runner);
    const subcommand = { jest: "jest", vitest: "vitest run", "react-scripts": "react-scripts test" }[runner];
    return { test: `${LOCAL[pm]} ${subcommand} ${flags}`, testResults };
  }
  const [first, ...more] = segments(script);
  const call = more.length === 0 ? runnerCall(first.words, pkg.scripts ?? {}) : undefined;
  const extra =
    call &&
    scriptFlags(
      call.runner,
      call.args.map((a) => a.text),
    );
  if (call && extra) {
    const { flags, testResults } = results(ctx, call.runner);
    // Only npm needs `--` before the script's arguments; the others pass it on to the runner.
    const separator = pm === "npm" ? " --" : "";
    return { test: [`${pm} run test${separator}`, ...extra, flags].join(" "), testResults };
  }
  const runner = call?.runner ?? localRunner(ctx.root, script, pkg);
  return runner ? indirectTestCommand(ctx, pkg, pm, runner) : { test: `${pm} run test` };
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
