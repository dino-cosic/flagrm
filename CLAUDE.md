# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```sh
npm install
npm run ci                 # typecheck + lint + build + tests (what CI and prepublishOnly run)
npm run build              # clean dist/ and compile with tsc
npm test                   # vitest run
npx vitest run test/hook.test.ts            # one test file
npx vitest run test/verify.test.ts -t "build breaks"   # tests whose name matches
npm run lint:fix           # biome check --write (formatting + organize imports)
npm run dev -- list --config test/fixtures/realistic/before/flagrm.config.yaml   # run the CLI from source via tsx
```

`npm run typecheck` checks `src/` and `test/` (`tsconfig.test.json`, fixtures excluded); `tsconfig.json` alone is the build. `test/cli.test.ts` and `test/skills.test.ts` spawn the **built** `dist/cli.js`; Vitest's global setup (`test/support/build.ts`) rebuilds it first whenever `src/` is newer. Node >= 22.12, ESM (`"type": "module"`, NodeNext resolution: relative imports use `.js` extensions).

Biome excludes `dist/`, `examples/`, `skills/` and `test/fixtures/`. Never reformat fixtures; they are verbatim inputs.

## What flagrm is

A CLI that gives AI coding agents (Claude Code, Copilot, Codex) guardrails for removing feature flags. **The agent does the reasoning and edits; flagrm never edits source code.** It only records a baseline and deterministically decides when the removal is done. Per CONTRIBUTING, a new command or check should be something an agent can't cheaply and reliably do itself.

Flow: `init` installs config + skills + Stop hook → agent runs `/flagrm-remove <flag>` (`skills/flagrm-remove/SKILL.md`) → `flagrm baseline <flag>` records git sha, build/test results and flag names in `.flagrm/<flag>/baseline.json` → agent edits, adding wrappers/aliases via `baseline --name X --kind wrapper|alias` → loops `flagrm verify <flag>` until exit 0 → the Stop hook (`flagrm hook stop`) blocks Claude Code from finishing, once tracked files other than the config changed (or the last verify used `--skip`), unless `verify.json` passed for the *exact current tree*.

## Architecture

- `src/cli.ts`: commander entry point for every command; actions parse options, call a core function (`takeBaseline`, `verifyFlag`, ...) and print. Output formatting lives in `src/core/report.ts` (and `markdown.ts` for `verify --md`).
- `src/core/baseline.ts`: `takeBaseline` and reading/writing/changing `baseline.json`. Around it: `paths.ts` (`.flagrm/<flag>/` files), `run-command.ts` (build/test/lint runs with timeout and process-tree kill), `logs.ts` (error excerpts from command logs), `command-gaps.ts` (build commands verify can't rely on, as the adapter's `buildGaps` judges them).
- `src/core/types.ts`: the shared vocabulary. `CHECK_IDS` lists the verify checks; **bump `JSON_SCHEMA_VERSION` when a `--json` / `baseline.json` / `verify.json` shape changes incompatibly**, which since 1.0 means a major release (README "Versioning"); adding fields doesn't need a bump.
- `src/core/verify/`: `index.ts` orchestrates four checks against the baseline: `leftovers` (recorded names still in code/config; comment mentions are warnings), `dead-code` (new compiler unused-diagnostics in changed files, delegated to the adapter), `build` and `tests` (`commands.ts`, with per-test comparison from TRX/JUnit via `test-results.ts`; `removed-tests.ts` explains tests that no longer run, reading Go, Java and Python ones from their declaration in `test-declarations.ts`). Exit codes: 0 pass, 1 fail, 2 usage error.
- `src/core/hook.ts` + `git.ts`: the Stop hook compares a *tree fingerprint* (git tree id of the working dir as it would be committed, ignoring `.flagrm/`, computed without touching the real index) against the one stored in `verify.json`. The hook always exits 0 and signals blocking via its output.
- Text analysis layer: `scan.ts`, `mentions.ts`, `discover.ts`, `inventory.ts`, `source-text.ts` (lexical masking of strings/comments).
- `src/adapters/{angular,dotnet,typescript,go,java,python,generic}`: implement the `Adapter` interface in `core/adapter.ts`. `defaultGlobs` and `discover` are required; everything an adapter knows about its stack is an optional hook that core calls instead of comparing adapter ids: `detect` and `configLines` (`init`), `flow`, `scopeFiles`, `ignoreGlobs` (default `IGNORE_GLOBS`; `SOURCE_IGNORE_GLOBS` keeps `bin`/`obj`), `defaultCommands`, `buildGaps`, `resultsHint` and `logNamesTests` (`doctor`), `configKeys` (`leftovers`) and `unusedDiagnostics` (diagnostics, or `{ skipped: reason }`). Default methods and attributes are data in `core/adapter-defaults.ts`; `core/detect-markers.ts` has the helpers for `detect`.
- `src/adapters/typescript` (React and Node) also holds the analysis of TypeScript sources that Angular shares: flag registries, renamed imports, value holders, unused code (`registries.ts`, `aliases.ts`, `holders.ts`, `unused.ts`). What only React needs is opt-in (`collectSites` with `functions: true`, `javascript: true` for unused code), so Angular stays as it is. A `camelCased` candidate (`useFlags().newCheckout`) is matched to the workspace's flag in `inventory.ts` and `leftovers.ts`.
- `src/adapters/shared/lexical-flow.ts`: the value flow for languages read as text; an adapter passes it a small `FlowLanguage` (statement start, assignment target, wrapper). `src/adapters/python/`: Ruff (`unused.ts`) is the only process an adapter starts, only during `verify`, never from the Stop hook; `core/python-lines.ts` reads Python's blocks and logical lines.
- Adding an adapter: add its id to `ADAPTER_IDS` in `core/config.ts` (detection asks in that order) and its entry to `ADAPTER_DEFAULTS`, implement it in `src/adapters/<id>/`, register it in `core/registry.ts`, put tests that need the real toolchain in `test/toolchains/` with `withToolchain` (CI's `toolchains` job), and document it in the README, `CHANGELOG.md` and the skill's `patterns.md`.
- `src/core/install.ts` + `tools.ts` + `skill-dirs.ts`: what `init`/`update` write, per AI tool in the config's `tools:` (`TOOL_IDS` in `config.ts`): Claude Code gets skills in `.claude/skills/` and the `.claude/settings.json` Stop hook, Copilot skills in `.github/skills/` and `.github/prompts/*.prompt.md`, Codex skills in `.agents/skills/` and an `AGENTS.md` block; skills are stamped with `metadata.flagrm-version`; plus the `.gitignore` entry. `init` asks which tools (or `--tool`) and never overwrites or deletes.
- `src/core/scope.ts` + `adapters/dotnet/setup.ts`: machine setup checks (SDK vs global.json, `cargo`, Docker) used by `doctor` and `flagrm scope`, which writes `flagrm.slnf` and edits the config's commands in place (yaml Document API). Probes are injectable for tests.
- `src/core/sources/` + `stale.ts`: `flagrm stale`, the only command that goes online. `sources/launchdarkly.ts` implements the `FlagSource` interface (GET only, injectable `fetch`/`sleep`; tests use `test/fixtures/launchdarkly/`); `stale.ts` is pure (takes `now`) and turns what the source read plus the inventory's names into `remove`/`unreferenced`/`keep`. A `SourceError` exits 3; every other command keeps 0/1/2.
- `src/core/config.ts`: `flagrm.config.yaml` parsing. Top-level and project keys are declared once, in the `CONFIG_KEYS` / `PROJECT_KEYS` tables (key → parser); the known-key list and `ProjectOptions` derive from them. `launchdarkly:` keys still have their own `KNOWN_LAUNCHDARKLY_KEYS`. A new key also goes in the README. `readConfig` returns unknown-key warnings instead of printing them; the CLI prints them, `doctor` reports them, the Stop hook ignores them.
- `skills/`: the agent-facing product (markdown, shipped in the npm package). `test/skills.test.ts` enforces that skills only reference real CLI commands/options and stay short, so update it alongside CLI changes.

## Tests and fixtures

- `test/fixtures/realistic/{before,after}`: a real Angular + .NET removal of `NewCheckout` (`ExpressShipping` must survive). `after/` is the golden result and may only edit or delete `before/` files (`realistic-fixture.test.ts` enforces this). The verify tests run against it.
- `test/fixtures/generic-go/{before,after}`: the generic adapter fixture.
- `test/fixtures/go-service/{before,after}`: the Go adapter fixture. `go test -json` events are read by `core/go-test-json.ts`, for test results and error excerpts in every adapter.
- `test/fixtures/java-spring/{before,after}`: a Spring removal of `features.new-checkout` (Maven); the toolchain test adds a Gradle build to it.
- `test/support/projects.ts`: `projectContext()` builds a `ProjectContext` the way the CLI does. `test/support/removal.ts`: `removal(name, flag)` runs a fixture removal in a scratch repository. `test/support/toolchain.ts`: `withToolchain()` skips a suite without its programs, and in CI (`CI` set) altogether; with `FLAGRM_REQUIRE_TOOLCHAINS=1` a missing program fails it.

## Conventions

- Conventional Commits (`feat:`, `fix:`, `docs:`, ...).
- User-facing changes get a line under "Unreleased" in `CHANGELOG.md`.
- Semver since 1.0: the README's "Versioning" section lists what a minor release must not break.
- Releases: bump `package.json`/`package-lock.json` and date the CHANGELOG entry in a `chore: release X.Y.Z` PR, then push a `vX.Y.Z` tag; `.github/workflows/release.yml` stages it on npm (`npm stage publish`, trusted publishing), a maintainer approves it with 2FA on npmjs.com, and the GitHub Release is created after that.
