/**
 * Python's compiler reports nothing unused, so unused imports and variables
 * come from the project's own Ruff: each changed file's text now and at the
 * baseline, on stdin, with only those two rules and none of the project's
 * settings. Ruff is never installed, and its failure is never a pass.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  newDiagnostics,
  type ProjectContext,
  type UnusedDiagnostic,
  type UnusedDiagnosticsInput,
  type UnusedDiagnosticsResult,
} from "../../core/adapter.js";
import { toLf } from "../../core/text-utils.js";
import { relativePath } from "../../core/util.js";
import { pythonEnvironment } from "./commands.js";

/** Runs `args` (the program first) with `stdin`; stdout, or undefined when Ruff could not run. */
export type RuffRunner = (args: string[], stdin: string, cwd: string) => string | undefined;

/** A line of stderr that reports an error; `warning:` lines don't count. */
const FAILURE = /^error:|Failed to parse/m;

/** No shell, so a file name is never read as anything but an argument. */
export function spawnRuff(args: string[], stdin: string, cwd: string, timeout = 60_000): string | undefined {
  const [program, ...rest] = args;
  const run = spawnSync(program, rest, {
    cwd,
    input: stdin,
    encoding: "utf8",
    timeout,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  // With `--exit-zero`, any other exit code means Ruff itself failed.
  if (run.error || run.status !== 0) return undefined;
  // A file Ruff couldn't read may only be said on stderr, beside an empty list.
  return FAILURE.test(stripVTControlCharacters(run.stderr)) ? undefined : run.stdout;
}

const UNUSED = new Set(["F401", "F841"]);

interface RuffDiagnostic {
  code?: unknown;
  message?: unknown;
  location?: { row?: unknown };
}

/** Ruff's JSON output, or undefined when it is anything else. */
function parse(output: string): RuffDiagnostic[] | undefined {
  try {
    const found: unknown = JSON.parse(output);
    return Array.isArray(found) && found.every((d) => typeof d === "object" && d !== null) ? found : undefined;
  } catch {
    return undefined;
  }
}

/** The command that runs the project's Ruff. */
function ruff(root: string, stop: string): string[] {
  const { kind, prefix } = pythonEnvironment(root, process.platform, stop);
  // Plain `uv run` may install packages or update uv.lock.
  if (kind === "uv") return ["uv", "run", "--no-sync", "ruff"];
  const [program, ...rest] = prefix;
  // Spawned without a shell: the virtual environment's Python by its full path.
  return [kind === "venv" ? path.join(root, program) : program, ...rest, "ruff"];
}

export function pythonUnusedDiagnostics(
  ctx: ProjectContext,
  input: UnusedDiagnosticsInput,
  run: RuffRunner = spawnRuff,
): UnusedDiagnosticsResult | { skipped: string } {
  const current: UnusedDiagnostic[] = [];
  const before: UnusedDiagnostic[] = [];
  const unparsed: string[] = [];
  const command = ruff(ctx.root, ctx.config.root);
  for (const file of input.changedFiles.filter((f) => f.endsWith(".py"))) {
    const args = [
      ...command,
      "check",
      "--isolated",
      "--no-cache",
      "--exit-zero",
      "--select",
      [...UNUSED].join(),
      "--output-format",
      "json",
      // One argument, so that a name starting with `-` isn't an option.
      `--stdin-filename=${file}`,
      "-",
    ];
    const check = (text: string): UnusedDiagnostic[] | "unparsed" | undefined => {
      const output = run(args, text, ctx.root);
      const found = output === undefined ? undefined : parse(output);
      if (!found) return undefined;
      // Only the two rules were asked for: anything else is a syntax error.
      if (found.some((d) => !UNUSED.has(d.code as string))) return "unparsed";
      return found.map((d) => ({
        file,
        line: Number(d.location?.row) || 1,
        code: String(d.code),
        message: String(d.message),
      }));
    };
    const now = check(toLf(fs.readFileSync(file, "utf8")));
    const baseline = input.baselineText(file);
    // Without findings now there is nothing to subtract from, so no second start.
    const was = Array.isArray(now) && now.length > 0 && baseline !== undefined ? check(toLf(baseline)) : [];
    if (now === undefined || was === undefined) return { skipped: "Ruff is not installed or could not run" };
    if (now === "unparsed" || was === "unparsed") unparsed.push(relativePath(ctx.root, file));
    else {
      current.push(...now);
      before.push(...was);
    }
  }
  return {
    diagnostics: newDiagnostics(current, before),
    compared: true,
    ...(unparsed.length ? { unchecked: `Ruff could not parse ${unparsed.join(", ")}, so it wasn't checked` } : {}),
  };
}
