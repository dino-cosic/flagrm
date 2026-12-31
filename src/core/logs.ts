/** Reading command logs: the lines that explain why a build or test run failed. */

import fs from "node:fs";
import { goLogText } from "./go-test-json.js";

function readLog(log: string | undefined): string | undefined {
  if (!log) return undefined;
  try {
    return fs.readFileSync(log, "utf8");
  } catch {
    return undefined;
  }
}

function clean(text: string): string[] {
  return (
    text
      .split(/\r?\n/)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colors (ngc colors even when piped)
      .map((line) => line.replace(/\u001b\[[0-9;]*m/g, "").trim())
      .filter((line) => line && !line.startsWith("$ "))
  );
}

/**
 * A log's non-blank lines, trimmed, without ANSI colors or the `$ <command>`
 * header; undefined when unreadable. The events of `go test -json` are
 * replaced by the text Go printed.
 */
export function logLines(log: string | undefined): string[] | undefined {
  const text = readLog(log);
  return text === undefined ? undefined : clean(goLogText(text) ?? text);
}

/** What Go prints about a failure without the word error: a location, a panic, a failed test. */
const GO_PROBLEM = /\.go:\d+(?::\d+)?: |^(?:panic: |--- FAIL: )/;

/** A log line that reports an error: not a compiler warning, nor a summary such as `0 Error(s)`. */
export function looksLikeError(line: string): boolean {
  return /\berror\b|\bfailed\b|✗|×/i.test(line) && !/:\s*warning\b/i.test(line) && !/^\d+ Error\(s\)$/i.test(line);
}

/**
 * Up to `max` distinct lines of a log that look like errors, so the reader sees
 * why a command failed without opening the log. Compiler warnings and summary
 * lines such as `0 Error(s)` are skipped: in a large build they bury the one
 * real error. When no line looks like an error, the last `max` lines instead.
 */
export function errorExcerpt(log: string | undefined, max = 10): string[] {
  const text = readLog(log);
  if (text === undefined) return [];
  const go = goLogText(text, true);
  const all = clean(go ?? text);
  const lines = all.filter((line) => looksLikeError(line) || (go !== undefined && GO_PROBLEM.test(line)));
  // No line says error (e.g. "A compatible .NET SDK was not found"): the end of the log usually does.
  if (!lines.length) return all.slice(-max);
  return [...new Set(lines)].slice(0, max);
}
