/**
 * The react-node fixture with its removal done and real runners to call: the
 * repository's own `node_modules` in both projects. React isn't installed, so
 * the web app type-checks against a few declarations.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ToolConfig } from "../../src/core/config.js";
import type { VerifyReport } from "../../src/core/types.js";
import { removal } from "./removal.js";

const MODULES = path.resolve(import.meta.dirname, "..", "..", "node_modules");

// The commands run through npm, which would otherwise look for a newer npm now and then.
process.env.npm_config_update_notifier = "false";

const REACT = `declare module "react" {
  export const lazy: any;
  export const Suspense: any;
}
declare module "launchdarkly-react-client-sdk" {
  export function useFlags(): any;
}
declare namespace JSX {
  interface IntrinsicElements {
    [name: string]: any;
  }
}
`;

/** A committed repository of the fixture with `node_modules` in both projects, and a baseline that ran them. */
export async function removed(adjust: (config: ToolConfig) => void) {
  const r = removal("react-node", "new-checkout", adjust);
  r.write("web/src/react.d.ts", REACT);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: r.dir });
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "declarations");
  // Ignored by the fixture's .gitignore; a junction needs no rights on Windows.
  for (const project of ["web", "api"]) fs.symlinkSync(MODULES, path.join(r.dir, project, "node_modules"), "junction");
  await r.baseline();
  r.applyAfter();
  // applyAfter drops tracked files after/ doesn't have.
  r.write("web/src/react.d.ts", REACT);
  return r;
}

export const check = (report: VerifyReport, id: string) => report.checks.find((c) => c.id === id);
export const deleted = (report: VerifyReport) => report.tests.flatMap((t) => t.deleted).join("\n");
export const project = (config: ToolConfig, name: string) => {
  const found = config.projects.find((p) => p.name === name);
  if (!found) throw new Error(`no project ${name}`);
  return found;
};

/** `vite build` needs a page to bundle: the type-check is the part that can break. */
export const web = (config: ToolConfig) => {
  project(config, "web").build = "npx --no -- tsc --noEmit";
};
