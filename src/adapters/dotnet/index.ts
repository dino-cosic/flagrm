import path from "node:path";
import type { Adapter, ProjectContext } from "../../core/adapter.js";
import { DEFAULT_BACKEND_ATTRIBUTES, DEFAULT_BACKEND_METHODS } from "../../core/adapter-defaults.js";
import type { DetectedProject } from "../../core/detect.js";
import { commonDir, topmost } from "../../core/detect-markers.js";
import { discoverInText } from "../../core/discover.js";
import { BACKEND_GLOBS } from "../../core/scan.js";
import type { FlagCandidate } from "../../core/types.js";
import { relativePath } from "../../core/util.js";
import { dotnetFlow } from "./flow.js";
import { dotnetUnusedDiagnostics } from "./unused.js";

/** Discover candidate flag names (appsettings config keys, [FeatureGate] args, eval-call literals, *Flags constants/enums). */
export function discoverDotnetFlags(ctx: ProjectContext): FlagCandidate[] {
  const out: FlagCandidate[] = [];
  const classify = { evalMethods: ctx.project.methods, attributes: ctx.project.attributes };
  for (const file of ctx.files) {
    const text = ctx.text(file);
    if (text === undefined) continue;
    out.push(...discoverInText(text, file, ctx.name, classify));
  }
  return out;
}

/** The commented-out commands `init` writes, on the solution that marked the project. */
function configLines(p: DetectedProject): string[] {
  const solution = /\.slnx?$/.test(p.marker) ? ` ${path.posix.basename(p.marker)}` : "";
  const inProject = p.path === "." ? "./" : `./${p.path}/`;
  return [
    `    # build: dotnet build${solution} --no-incremental`,
    `    # test: dotnet test${solution} --logger trx`,
    `    # testResults: ${inProject}**/TestResults/*.trx`,
    `    # methods: [${DEFAULT_BACKEND_METHODS.join(", ")}]`,
    `    # attributes: [${DEFAULT_BACKEND_ATTRIBUTES.join(", ")}]`,
  ];
}

export const dotnetAdapter: Adapter = {
  id: "dotnet",
  defaultGlobs: BACKEND_GLOBS,
  // Each top-level solution, or the directory holding the `.csproj` files when there is none.
  detect: ({ find }) => {
    const solutions = topmost(find("**/*.{sln,slnx}"));
    if (solutions.length) return solutions.map((marker) => ({ path: path.posix.dirname(marker), marker }));
    const projects = find("**/*.csproj").sort();
    return projects.length ? [{ path: commonDir(projects), marker: projects[0] }] : [];
  },
  configLines,
  // An incremental `dotnet build` skips compiling up-to-date projects and prints none of their
  // warnings, so a baseline taken on a built tree records no pre-existing unused code.
  buildGaps: (command) => {
    if (!command || !/\bdotnet\s+build\b/.test(command)) return [];
    if (/--no-incremental\b|[-/]t(arget)?:\s*Rebuild\b/i.test(command)) return [];
    const message =
      "`dotnet build` without `--no-incremental` skips up-to-date projects and prints none of their warnings, so the dead-code check may report existing unused code as new: add `--no-incremental` to `build`";
    return [{ message }];
  },
  resultsHint: (_ctx, { fromProject, fromConfig }) =>
    `add \`--logger trx --results-directory "${fromProject}"\` to the test command and set testResults: ${fromConfig}/*.trx`,
  discover: async (ctx) => discoverDotnetFlags(ctx),
  flow: (ctx, flags) => dotnetFlow(ctx, flags, ctx.project.methods),
  // --no-incremental: an up-to-date project skips compiling and prints none of its
  // warnings, so the baseline's dead-code comparison would have nothing to subtract.
  // TRX under .flagrm/, so verify compares tests by name (known failures) out of the box.
  defaultCommands: (ctx) => {
    const dir = path.join(ctx.config.root, ".flagrm", "test-results", ctx.name);
    return {
      build: "dotnet build --no-incremental",
      test: `dotnet test --logger trx --results-directory "${relativePath(ctx.root, dir) || "."}"`,
      testResults: path.join(dir, "*.trx"),
    };
  },
  unusedDiagnostics: (_ctx, input) => dotnetUnusedDiagnostics(input),
};
