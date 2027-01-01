/**
 * Go rejects unused imports and local variables, so they are compiler errors
 * in the build log. Their wording changed between Go versions.
 */

import path from "node:path";
import {
  newDiagnostics,
  type ProjectContext,
  type UnusedDiagnostic,
  type UnusedDiagnosticsInput,
  type UnusedDiagnosticsResult,
} from "../../core/adapter.js";
import { goLogText } from "../../core/go-test-json.js";

const LOCATION = /^(?:vet: )?(.+?\.go):(\d+):\d+: (.*)$/;

const UNUSED: Array<[string, RegExp]> = [
  ["unused-variable", /^(?:\w+ declared (?:and|but) not used|declared and not used: \w+)$/],
  [
    "unused-import",
    /^(?:imported (?:and|but) not used: "[^"]+"(?: as \w+)?|"[^"]+" imported(?: as \w+)? (?:and|but) not used(?: as \w+)?)$/,
  ],
];

/** Unused-code errors in `files`. Go writes paths from the directory it runs in, the module's. */
function parse(log: string, root: string, files: Set<string>): UnusedDiagnostic[] {
  const seen = new Set<string>();
  const out: UnusedDiagnostic[] = [];
  for (const line of (goLogText(log) ?? log).split(/\r?\n/)) {
    const [, rel, at, message] = LOCATION.exec(line.trimEnd()) ?? [];
    const code = rel && UNUSED.find(([, pattern]) => pattern.test(message))?.[0];
    if (!code) continue;
    const file = path.resolve(root, rel);
    const key = `${file}:${at}:${message}`;
    if (!files.has(file) || seen.has(key)) continue;
    seen.add(key);
    out.push({ file, line: Number(at), code, message });
  }
  return out;
}

export function goUnusedDiagnostics(
  ctx: ProjectContext,
  input: UnusedDiagnosticsInput,
): UnusedDiagnosticsResult | undefined {
  if (input.buildLog === undefined) return undefined;
  const files = new Set(input.changedFiles.map((f) => path.resolve(f)));
  const current = parse(input.buildLog, ctx.root, files);
  if (input.baselineBuildLog === undefined) return { diagnostics: current, compared: false };
  return {
    diagnostics: newDiagnostics(current, parse(input.baselineBuildLog, ctx.root, files)),
    compared: true,
  };
}
