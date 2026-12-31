/**
 * `flagrm doctor`: is this repository ready for an agent to remove a flag?
 * Config, build/test/lint commands, git, .gitignore, the installed skills and
 * hook, and baselines left behind by abandoned removals.
 */

import fs from "node:fs";
import path from "node:path";
import { realProbes, type SetupProbes } from "../adapters/dotnet/setup.js";
import type { Adapter, ProjectContext, Workspace } from "./adapter.js";
import { changeFilter, changeFilterAt } from "./change-filter.js";
import { buildGaps } from "./command-gaps.js";
import { findConfigFile, readConfig, TOOL_IDS, type ToolId } from "./config.js";
import { projectCommands } from "./config-snapshot.js";
import { gitState, isAncestor } from "./git.js";
import { committedUnverified, HOOK_DEBUG_ENV } from "./hook.js";
import { installedSkillVersion, stopHookState } from "./install.js";
import { errorExcerpt } from "./logs.js";
import { packageVersion } from "./package.js";
import { resolveProjects } from "./registry.js";
import { runCheck } from "./run-command.js";
import { setupReport } from "./scope.js";
import { SKILLS, TOOL_SKILL_DIRS } from "./skill-dirs.js";
import { detectTestRunner, testResultsHint } from "./test-runner.js";
import { savedTools } from "./tools.js";
import type { Baseline } from "./types.js";
import { compareVersions, onPath, readJson, relativePath } from "./util.js";
import { hasTestNames } from "./verify/test-results.js";

export type DoctorStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  status: DoctorStatus;
  message: string;
  /** Supporting lines, e.g. the errors from a failed command's log. */
  details?: string[];
}

export interface DoctorReport {
  /** `fail` when any check fails; warnings don't fail doctor. */
  status: "ok" | "fail";
  checks: DoctorCheck[];
}

export interface DoctorOptions {
  config?: string;
  /** Also run each build, test and lint command. */
  run?: boolean;
  /** What the machine has (SDKs, `cargo`, Docker); the real machine by default. */
  probes?: SetupProbes;
  /** Environment variables, for the LaunchDarkly token check; `process.env` by default. */
  env?: NodeJS.ProcessEnv;
}

/** How to get test results for a project without `testResults`, from its adapter or else by the runner detected. */
function missingResultsFix(adapter: Adapter, ctx: ProjectContext, root: string): string {
  const dir = path.join(root, ".flagrm", "test-results", ctx.name);
  const fromProject = relativePath(ctx.root, dir) || ".";
  const fromConfig = `./${relativePath(root, dir)}`;
  return (
    adapter.resultsHint?.(ctx, { fromProject, fromConfig, root }) ??
    testResultsHint(detectTestRunner(ctx.root), fromProject, fromConfig, false, root)
  );
}

/** Check the setup in `cwd`: config and commands, git, .gitignore, skills, hook and abandoned baselines. */
export async function runDoctor(cwd: string, options: DoctorOptions = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const add = (status: DoctorStatus, message: string, details?: string[]) =>
    checks.push({ status, message, ...(details?.length ? { details } : {}) });
  // Skills, hook and .gitignore live next to the config, which may be in a parent of `cwd`.
  const configFile = options.config ? path.resolve(cwd, options.config) : findConfigFile(cwd);
  const root = configFile ? path.dirname(configFile) : cwd;
  await configChecks(cwd, configFile, options, add);

  const git = gitState(root);
  // flagrm's own setup files and `exclude`d paths aren't part of a removal, so they needn't be committed first.
  const dirty = git.dirtyFiles ?? [];
  const ignore = changeFilterAt(root);
  const other = dirty.filter((rel) => !ignore(rel));
  const setup = dirty.filter(changeFilter());
  if (git.sha === null) add("warn", "not a git repository: verify can't diff against the baseline");
  else if (other.length) add("warn", `${other.length} uncommitted files — commit or stash before a removal`);
  else if (setup.length)
    add(
      "ok",
      `working tree clean apart from flagrm's setup files (${setup.length}): commit them before or with the removal`,
    );
  else add("ok", "working tree clean");

  const gitignore = path.join(root, ".gitignore");
  const ignored = fs.existsSync(gitignore) && /^\/?\.flagrm\/?\s*$/m.test(fs.readFileSync(gitignore, "utf8"));
  add(
    ignored ? "ok" : "warn",
    ignored ? ".flagrm/ is gitignored" : "add .flagrm/ to .gitignore (flagrm init does this)",
  );

  // Only the tools the config lists, when it lists them.
  let tools: readonly ToolId[] = TOOL_IDS;
  try {
    tools = savedTools(root) ?? TOOL_IDS;
  } catch (err) {
    add("fail", `config: ${err instanceof Error ? err.message : String(err)}`);
  }
  const version = packageVersion();
  for (const dir of tools.map((t) => TOOL_SKILL_DIRS[t])) {
    const versions = SKILLS.map((s) => installedSkillVersion(path.join(root, dir, s)));
    if (versions.every((v) => v === undefined)) add("warn", `${dir}: skills not installed (run flagrm init)`);
    else if (versions.some((v) => v !== version)) {
      const newer = versions.find((v) => v !== undefined && compareVersions(v, version) > 0);
      const found = newer ?? versions.find((v) => v !== version) ?? "missing";
      // Newer skills come from a teammate's upgrade: updating from here would downgrade them.
      const fix = newer ? `upgrade flagrm: npm install, or npm install -g flagrm@${newer}` : "run flagrm update";
      add("warn", `${dir}: skills from flagrm ${found}, this is ${version} (${fix})`);
    } else add("ok", `${dir}: skills ${version}`);
  }

  const hook = tools.includes("claude-code") ? stopHookState(root) : undefined;
  if (hook === "current") {
    add("ok", `Claude Code Stop hook installed (set ${HOOK_DEBUG_ENV}=1 to log its decisions to .flagrm/hook.log)`);
  } else if (hook === "outdated") add("warn", "Claude Code Stop hook runs an outdated command (run flagrm update)");
  else if (hook === "missing")
    add("warn", "Claude Code Stop hook missing from .claude/settings.json (run flagrm init)");

  if (git.sha !== null) {
    abandonedBaselines(root, add);
    unverifiedCommits(root, add);
  }
  return { status: checks.some((c) => c.status === "fail") ? "fail" : "ok", checks };
}

/** Config, project paths and commands of `configFile` (from --config or found from `cwd`). */
async function configChecks(
  cwd: string,
  configFile: string | undefined,
  options: DoctorOptions,
  add: (status: DoctorStatus, message: string, details?: string[]) => void,
): Promise<void> {
  if (!configFile) {
    add("fail", "no flagrm.config.yaml (run flagrm init)");
    return;
  }
  let root: string;
  let projects: ReturnType<typeof resolveProjects>;
  try {
    const { config, warnings } = readConfig({ config: configFile }, cwd);
    for (const warning of warnings) add("warn", `config: ${warning}`);
    root = config.root;
    projects = resolveProjects(config);
    // Only `flagrm stale` needs the token, so a missing one warns: removals without LaunchDarkly still work.
    // No request is made: doctor stays offline.
    const ld = config.launchdarkly;
    if (ld && !(options.env ?? process.env)[ld.tokenEnv]?.trim()) {
      add("warn", `launchdarkly: ${ld.tokenEnv} is not set — flagrm stale can't read project "${ld.project}"`);
    } else if (ld) add("ok", `launchdarkly: project "${ld.project}", token from ${ld.tokenEnv}`);
  } catch (err) {
    add("fail", `config: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  setupChecks(projects, root, options.probes ?? realProbes((exe) => onPath(exe, root)), add);
  for (const { adapter, ctx } of projects) {
    const commands = projectCommands(adapter, ctx);
    for (const check of ["build", "test", "lint"] as const) {
      const command = commands[check];
      if (!command) {
        // Lint is optional: verify skips it without a command, which is no problem.
        if (check !== "lint") {
          add(
            "warn",
            `${ctx.name}: no ${check} command — verify can't ${check === "build" ? "check the build" : "compare tests"}`,
          );
        }
        if (check === "build") {
          for (const gap of buildGaps(adapter, undefined, ctx)) add("warn", `${ctx.name}: ${gap.message}`);
        }
        continue;
      }
      const missing = simpleCommandProgram(command);
      if (missing && !onPath(missing, ctx.root)) {
        add("fail", `${ctx.name}: \`${missing}\` (from \`${command}\`) is not on PATH`);
        continue;
      }
      if (check === "build") {
        for (const gap of buildGaps(adapter, command, ctx)) add("warn", `${ctx.name}: ${gap.message}`);
      }
      if (check === "test" && !commands.testResults && !adapter.logNamesTests?.(command)) {
        add(
          "warn",
          `${ctx.name}: test command has no testResults — verify reads failing tests and counts from the log only and deleted tests from the diff, so it can't compare tests by name`,
          [`fix: ${missingResultsFix(adapter, ctx, root)}`],
        );
      }
      if (check === "test" && ctx.project.timeout === undefined) {
        add(
          "warn",
          `${ctx.name}: no timeout — a test runner left in watch mode keeps baseline and verify waiting forever`,
          [`fix: add \`timeout: <seconds>\` to the ${ctx.name} project, well above how long its tests take`],
        );
      }
      if (!options.run) {
        const source = commands.defaults.includes(check) ? " (adapter default)" : "";
        add("ok", `${ctx.name}: ${check} command \`${command}\`${source}`);
        continue;
      }
      const log = path.join(root, ".flagrm", "doctor", `${ctx.name}.${check}.log`);
      const run = await runCheck(ctx, check, command, log, undefined, commands.testResults);
      // Proven here rather than halfway through a removal: without readable results, verify can't compare tests.
      if (check === "test" && commands.testResults && !hasTestNames(run.results)) {
        add(
          "fail",
          `${ctx.name}: \`${command}\` wrote no test results matching ${relativePath(cwd, commands.testResults)}`,
          run.exitCode === 0 ? undefined : errorExcerpt(run.log, 3),
        );
        continue;
      }
      // A suite that is already red is no setup problem: the baseline records those tests as known failures.
      const redSuite = run.results?.failed && run.results.failedNames.length >= run.results.failed;
      if (run.exitCode !== 0 && !run.interrupted && redSuite) {
        const failed = run.results?.failed;
        add(
          "warn",
          `${ctx.name}: \`${command}\`: ${failed === 1 ? "1 test fails already — the baseline records it as a known failure" : `${failed} tests fail already — the baseline records them as known failures`}, which verify only warns about`,
        );
        continue;
      }
      // Lint debt is no setup problem: verify only warns about a lint run that already failed at the baseline.
      if (check === "lint" && run.exitCode !== 0 && !run.failure && !run.interrupted) {
        add(
          "warn",
          `${ctx.name}: \`${command}\` fails already (exit ${run.exitCode}) — verify only warns about lint errors the baseline had`,
          errorExcerpt(run.log, 3),
        );
        continue;
      }
      if (run.exitCode === 0) {
        add("ok", `${ctx.name}: \`${command}\` passed`);
        continue;
      }
      add(
        "fail",
        `${ctx.name}: \`${command}\` ${run.interrupted ? "did not finish" : "failed"} (${run.interrupted ?? `exit ${run.exitCode}`}, log ${relativePath(cwd, run.log ?? "")})`,
        run.failure ? [`setup problem: ${run.failure.message}`] : errorExcerpt(run.log, 3),
      );
    }
  }
}

/**
 * Whether the machine can build and test each .NET project: no SDK matching
 * global.json fails (nothing builds), a missing `cargo` or Docker warns (a
 * solution filter can leave out the projects that need them).
 */
function setupChecks(
  projects: Workspace,
  root: string,
  probes: SetupProbes,
  add: (status: DoctorStatus, message: string, details?: string[]) => void,
): void {
  for (const s of setupReport(projects, root, probes)) {
    if (s.sdk) add("fail", `${s.project}: ${s.sdk}`);
    const problems = s.setup?.problems ?? [];
    if (problems.length) {
      const out = s.setup?.leaveOut.length ?? 0;
      add(
        "warn",
        `${s.project}: ${problems.join("; ")} — \`flagrm scope\` shows the ${out} projects a solution filter would leave out`,
      );
    }
  }
}

/**
 * The program of a simple command (`dotnet build`, `CI=1 npm test`), for the
 * PATH check, or undefined when the command uses shell syntax (`&&`, `|`,
 * quotes, `$VAR`, redirections, ...). Those are left to the build and test
 * runs: parsing shell well enough to find every program is not worth it.
 */
export function simpleCommandProgram(command: string): string | undefined {
  if (/[;&|()<>`$"'\n{}]/.test(command)) return undefined;
  return command
    .trim()
    .split(/\s+/)
    .find((word) => !/^\w+=/.test(word));
}

/** `.flagrm/<flag>/` entries whose baseline commit is not in this branch's history. */
function abandonedBaselines(root: string, add: (status: DoctorStatus, message: string) => void): void {
  const dir = path.join(root, ".flagrm");
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sha = readJson<Partial<Baseline>>(path.join(dir, entry.name, "baseline.json"))?.git?.sha;
    if (sha && !isAncestor(root, sha)) {
      add(
        "warn",
        `.flagrm/${entry.name}: baseline commit ${sha.slice(0, 7)} is not in this branch's history — delete it if that removal was abandoned`,
      );
    }
  }
}

/** Removals committed on this branch but never verified: the Stop hook blocks every stop until one is verified or deleted. */
function unverifiedCommits(root: string, add: (status: DoctorStatus, message: string) => void): void {
  for (const { dir, flag } of committedUnverified(root)) {
    add(
      "warn",
      `.flagrm/${dir}: ${flag} removal was committed but never verified, so the Stop hook blocks — run flagrm verify ${flag}, or delete .flagrm/${dir} if it was abandoned`,
    );
  }
}
