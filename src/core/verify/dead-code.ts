/**
 * The `dead-code` check: compiler unused-code diagnostics in the changed
 * files that the baseline did not have (fail; warn when the adapter cannot
 * tell which ones are new), and declarations the removal left without
 * references, which compilers don't flag for public members (warn).
 */

import fs from "node:fs";
import path from "node:path";
import { fileAt } from "../git.js";
import type { CheckFinding, CheckResult } from "../types.js";
import { checkResult, plural, skippedResult, type VerifyContext } from "./context.js";
import { orphanFindings } from "./orphans.js";

export function deadCodeCheck(v: VerifyContext): CheckResult {
  const { findings, summary: compiler, analyzed } = compilerFindings(v);
  const orphans = orphanFindings(v);
  findings.push(...orphans);
  const summary = orphans.length
    ? `${compiler}; ${plural(orphans.length, "declaration")} left without references`
    : compiler;
  // A check that did not look at every changed file must not read as a pass (a found diagnostic still fails it).
  if (!analyzed && !findings.some((f) => f.severity === "fail" || f.severity === "warn")) {
    return skippedResult("dead-code", summary, findings);
  }
  return checkResult("dead-code", summary, findings);
}

/**
 * With nested projects, a file is in both: the findings an outer project
 * repeats, to be left to the innermost one that reports them. What one project
 * reports twice stays.
 */
function fromOuterProjects(diagnosed: Map<CheckFinding, string>): Set<CheckFinding> {
  const key = (f: CheckFinding) => JSON.stringify([f.file, f.line, f.message]);
  const inner = new Map<string, { project?: string; root: string }>();
  for (const [f, root] of diagnosed) {
    const kept = inner.get(key(f));
    if (!kept || root.length > kept.root.length) inner.set(key(f), { project: f.project, root });
  }
  return new Set([...diagnosed.keys()].filter((f) => inner.get(key(f))?.project !== f.project));
}

function compilerFindings(v: VerifyContext): { findings: CheckFinding[]; summary: string; analyzed: boolean } {
  const sha = v.baseline.git.sha;
  if (!sha || !v.changedFiles) {
    const reason = sha
      ? "the baseline commit is no longer reachable (amended, rebased or garbage-collected)"
      : "the baseline has no git commit to diff against";
    return {
      findings: [{ severity: "info", message: `compiler diagnostics skipped: ${reason}` }],
      summary: "compiler diagnostics skipped",
      analyzed: false,
    };
  }
  let findings: CheckFinding[] = [];
  /** The compiler's findings, with the root of the project that reported each. */
  const diagnosed = new Map<CheckFinding, string>();
  let supported = false;
  const unread: string[] = [];
  /** Projects per reason their adapter can't look for unused code. */
  const unchecked = new Map<string, string[]>();
  for (const { adapter, ctx } of v.projects) {
    if (!adapter.unusedDiagnostics) continue;
    supported = true;
    const inProject = new Set(ctx.files);
    const changedFiles = v.changedFiles
      .map((rel) => path.join(v.root, rel))
      .filter((file) => inProject.has(file) && fs.existsSync(file));
    if (changedFiles.length === 0) continue;
    const readLog = (log?: string) => {
      try {
        return log ? fs.readFileSync(log, "utf8") : undefined;
      } catch {
        return undefined;
      }
    };
    const buildLog = readLog(v.runs.find((r) => r.project === ctx.name && r.check === "build")?.log);
    const baselineBuildLog = readLog(
      v.baseline.checks?.find((r) => r.project === ctx.name && r.check === "build")?.log,
    );
    const result = adapter.unusedDiagnostics(ctx, {
      changedFiles,
      baselineText: (file) => fileAt(v.root, sha, path.relative(v.root, file)),
      buildLog,
      baselineBuildLog,
    });
    if (!result) {
      unread.push(ctx.name);
      findings.push({
        severity: "info",
        message: "compiler diagnostics skipped: no build output to read (the build check did not run)",
        project: ctx.name,
      });
      continue;
    }
    if ("skipped" in result) {
      unchecked.set(result.skipped, [...(unchecked.get(result.skipped) ?? []), ctx.name]);
      findings.push({
        severity: "info",
        message: `compiler diagnostics skipped: ${result.skipped}`,
        project: ctx.name,
      });
      continue;
    }
    if (result.unchecked) {
      unchecked.set(result.unchecked, [...(unchecked.get(result.unchecked) ?? []), ctx.name]);
      findings.push({
        severity: "info",
        message: `compiler diagnostics skipped: ${result.unchecked}`,
        project: ctx.name,
      });
    }
    for (const d of result.diagnostics) {
      const finding: CheckFinding = {
        severity: result.compared ? "fail" : "warn",
        message: `${d.code} ${d.message}${result.compared ? "" : " (the baseline has no build log, so it may predate the removal)"}`,
        project: ctx.name,
        file: d.file,
        line: d.line,
      };
      diagnosed.set(finding, ctx.root);
      findings.push(finding);
    }
  }
  const repeated = fromOuterProjects(diagnosed);
  const count = diagnosed.size - repeated.size;
  if (repeated.size) findings = findings.filter((f) => !repeated.has(f));
  if (!supported) {
    return { findings, summary: "compiler diagnostics skipped: no adapter reports unused code here", analyzed: false };
  }
  const found = count ? plural(count, "new unused-code diagnostic") : "no new unused-code diagnostics";
  if (unread.length) unchecked.set("no build output", [...(unchecked.get("no build output") ?? []), ...unread]);
  if (unchecked.size === 0) return { findings, summary: found, analyzed: true };
  const skipped = [...unchecked].map(
    ([reason, names]) => `compiler diagnostics skipped for ${names.join(", ")}: ${reason}`,
  );
  return { findings, summary: [...(count ? [found] : []), ...skipped].join("; "), analyzed: false };
}
