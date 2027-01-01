/** The TypeScript adapter: React and Node projects, written in TypeScript or JavaScript. */

import path from "node:path";
import type { Adapter } from "../../core/adapter.js";
import { SOURCE_IGNORE_GLOBS } from "../../core/scan.js";
import { detectTestRunner, testResultsHint } from "../../core/test-runner.js";
import { typescriptBuildGaps, typescriptCommands } from "./commands.js";
import { detectTypeScriptProjects } from "./detect.js";
import { discoverTypeScriptFlags } from "./discover.js";
import { typescriptFlow } from "./flow.js";
import { typescriptUnusedDiagnostics } from "./unused.js";

const TYPESCRIPT_GLOBS = [
  "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  // Templates of the frameworks a React or Node repository often also holds.
  "**/*.{html,vue,svelte,astro,mdx}",
  "**/*.{json,yaml,yml}",
  "**/.env",
  "**/.env.*",
  "!**/package-lock.json",
  "!**/pnpm-lock.yaml",
  "!**/*.min.js",
];

export const typescriptAdapter: Adapter = {
  id: "typescript",
  searchesJson: true,
  defaultGlobs: TYPESCRIPT_GLOBS,
  // Source often lives in `bin`; these folders hold built copies of it.
  ignoreGlobs: [
    ...SOURCE_IGNORE_GLOBS,
    "**/.next/**",
    "**/build/static/**",
    "**/out/_next/**",
    "**/storybook-static/**",
  ],
  detect: detectTypeScriptProjects,
  buildGaps: typescriptBuildGaps,
  resultsHint: (ctx, { fromProject, fromConfig, root }) => {
    const runner = detectTestRunner(path.resolve(ctx.root));
    return testResultsHint(runner, fromProject, fromConfig, runner.kind === "jest" || runner.kind === "vitest", root);
  },
  discover: async (ctx) => discoverTypeScriptFlags(ctx),
  flow: (ctx, flags) => typescriptFlow(ctx, flags, ctx.project.methods),
  defaultCommands: typescriptCommands,
  unusedDiagnostics: (_ctx, input) => typescriptUnusedDiagnostics(input, { javascript: true }),
};
