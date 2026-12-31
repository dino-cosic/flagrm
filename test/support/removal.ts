/**
 * A fixture removal in a scratch git repository: `test/fixtures/<name>/before`
 * committed, a baseline of it, then `after/` (or any other edit) on top and
 * `verify`. The directories are removed after the test file.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
import { takeBaseline } from "../../src/core/baseline.js";
import { loadConfig, type ToolConfig } from "../../src/core/config.js";
import { resolveProjects } from "../../src/core/registry.js";
import type { CheckId, VerifyReport } from "../../src/core/types.js";
import { verifyFlag } from "../../src/core/verify/index.js";

const FIXTURES = path.resolve(import.meta.dirname, "..", "fixtures");

export interface Removal {
  dir: string;
  /** `flagrm baseline`; `checks: false` is `--no-checks`. */
  baseline(options?: { checks?: boolean }): Promise<void>;
  /** Make the tracked files match after/. */
  applyAfter(): void;
  write(rel: string, text: string): void;
  /** `flagrm verify --no-reuse`, so every call runs the commands. */
  verify(skip?: CheckId[]): Promise<VerifyReport>;
}

const created: string[] = [];

afterAll(() => {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Copies test/fixtures/<name>/before to a temp git repository with one commit. */
export function removal(name: string, flag: string, adjust?: (config: ToolConfig) => void): Removal {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-removal-")));
  created.push(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const workspace = () => {
    const config = loadConfig({}, dir);
    adjust?.(config);
    return resolveProjects(config);
  };

  fs.cpSync(path.join(FIXTURES, name, "before"), dir, { recursive: true });
  const gitignore = path.join(dir, ".gitignore");
  const own = fs.existsSync(gitignore) ? fs.readFileSync(gitignore, "utf8") : "";
  const ignored = `${own}${own && !own.endsWith("\n") ? "\n" : ""}.flagrm/\n`;
  fs.writeFileSync(gitignore, ignored);
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");

  return {
    dir,
    async baseline(options = {}) {
      await takeBaseline(dir, workspace(), flag, { checks: options.checks });
    },
    applyAfter() {
      const after = path.join(FIXTURES, name, "after");
      for (const rel of git("ls-files").split("\n").filter(Boolean)) {
        if (!fs.existsSync(path.join(after, rel))) fs.rmSync(path.join(dir, rel));
      }
      fs.cpSync(after, dir, { recursive: true });
      // The repository's own ignore entries stay, whatever after/ has.
      fs.writeFileSync(gitignore, ignored);
    },
    write(rel, text) {
      const file = path.join(dir, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    },
    async verify(skip = []) {
      return (await verifyFlag(dir, workspace(), flag, { skip, reuse: false })).report;
    },
  };
}
