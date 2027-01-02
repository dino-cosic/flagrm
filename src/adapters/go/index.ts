/**
 * The Go adapter: one project per module, built with `go build` and tested
 * with `go test -json`, whose events name every test.
 */

import path from "node:path";
import type { Adapter } from "../../core/adapter.js";
import { ADAPTER_DEFAULTS } from "../../core/adapter-defaults.js";
import { SOURCE_IGNORE_GLOBS } from "../../core/scan.js";
import { discoverGeneric } from "../generic/discover.js";
import { lexicalFlow } from "../shared/lexical-flow.js";
import { goLanguage } from "./flow.js";
import { goUnusedDiagnostics } from "./unused.js";

export const GO_GLOBS = [
  "**/*.go",
  "**/*.{json,yaml,yml,toml}",
  "**/*.{tmpl,gohtml,html}",
  "**/.env",
  "**/.env.*",
  "!**/vendor/**",
];

const BUILD = "go build ./...";
const TEST = "go test -json ./...";

export const goAdapter: Adapter = {
  id: "go",
  searchesJson: true,
  defaultGlobs: GO_GLOBS,
  ignoreGlobs: SOURCE_IGNORE_GLOBS,
  // Every module is its own project: `./...` stops at a nested one.
  detect: ({ find }) =>
    find("**/go.mod")
      .filter((marker) => !/(?:^|\/)(?:vendor|testdata)\//.test(marker))
      .sort()
      .map((marker) => ({ path: path.posix.dirname(marker), marker })),
  configLines: () => [
    `    # build: ${BUILD}`,
    `    # test: ${TEST}`,
    `    # methods: [${ADAPTER_DEFAULTS.go.methods.join(", ")}]   # flag evaluation methods (defaults shown)`,
  ],
  defaultCommands: () => ({ build: BUILD, test: TEST }),
  logNamesTests: (command) => /\bgo\s+test\b/.test(command) && /(?<![\w-])--?json\b/.test(command),
  resultsHint: () => "use `go test -json`: its log names every test, so no testResults is needed",
  discover: async (ctx) => discoverGeneric(ctx),
  flow: (ctx, flags) => lexicalFlow(ctx, flags, goLanguage),
  unusedDiagnostics: goUnusedDiagnostics,
};
