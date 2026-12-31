/**
 * Tests that need a real toolchain (Go, Maven, pytest, ...), which not every
 * machine has. CI's `toolchains` job sets `FLAGRM_REQUIRE_TOOLCHAINS=1`, so a
 * toolchain that is missing there fails instead of skipping. Other CI jobs
 * (`CI` set) skip these suites: runners ship some toolchains, in any version.
 */

import { spawnSync } from "node:child_process";
import os from "node:os";
import { describe, it } from "vitest";

/** Programs whose version command isn't `--version`. */
const VERSION_ARGS: Record<string, string> = { go: "version" };

/**
 * Whether the program is on PATH and its version command exits 0: macOS has a
 * `java` on PATH that fails without a runtime. Through the shell, so Windows
 * finds `mvn.cmd` and `gradle.bat`.
 */
function available(program: string): boolean {
  const command = `${program} ${VERSION_ARGS[program] ?? "--version"}`;
  return spawnSync(command, { cwd: os.tmpdir(), shell: true, stdio: "ignore", timeout: 60_000 }).status === 0;
}

/**
 * Runs `suite` when every program is on PATH and answers its version command.
 * Otherwise skips it, or fails when FLAGRM_REQUIRE_TOOLCHAINS=1. In CI without
 * that variable it is skipped without asking.
 */
export function withToolchain(programs: string[], name: string, suite: () => void): void {
  const required = process.env.FLAGRM_REQUIRE_TOOLCHAINS === "1";
  if (process.env.CI && !required) {
    describe.skip(name, suite);
    return;
  }
  const missing = programs.filter((program) => !available(program));
  if (missing.length === 0) describe(name, suite);
  else if (required) {
    describe(name, () => {
      it("has its toolchain", () => {
        throw new Error(`not on PATH, or its version command fails: ${missing.join(", ")}`);
      });
    });
  } else describe.skip(name, suite);
}
