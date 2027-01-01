/**
 * The events of `go test -json` and `go build -json` (`go doc test2json`), and
 * the text they carry. Every command log may be read with this, so a line only
 * counts when it is written the way Go writes an event.
 */

export interface GoEvent {
  Action: string;
  /** Set on test events. */
  Package?: string;
  /** Set instead of `Package` on the build events of Go 1.24 and later. */
  ImportPath?: string;
  Test?: string;
  Output?: string;
}

const TEST_ACTIONS = new Set(["start", "run", "pause", "cont", "pass", "bench", "fail", "output", "skip", "attr"]);
const BUILD_ACTIONS = new Set(["build-output", "build-fail"]);

/** Go writes one object per line, without indentation, its first field one of these. */
const EVENT_START = /^\{"(?:Time|Action|ImportPath)":/;

export function goEvent(line: string): GoEvent | undefined {
  if (!EVENT_START.test(line)) return undefined;
  let event: GoEvent;
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (TEST_ACTIONS.has(event.Action)) return typeof event.Package === "string" ? event : undefined;
  return BUILD_ACTIONS.has(event.Action) && typeof event.ImportPath === "string" ? event : undefined;
}

/** An event the run was cut off in, or that other output was written into. */
export const isBrokenEvent = (line: string): boolean => EVENT_START.test(line) && !line.trimEnd().endsWith("}");

const testKey = (e: GoEvent) => `${e.Package ?? e.ImportPath}\0${e.Test ?? ""}`;

/**
 * A log with each event replaced by the text Go printed, or undefined when it
 * holds no event. Output split over several events is joined, per test.
 * `failuresOnly` leaves out what passing and skipped tests printed.
 */
export function goLogText(log: string, failuresOnly = false): string | undefined {
  const lines = log.split(/\r?\n/).map((line) => ({ line, event: goEvent(line) }));
  if (!lines.some((l) => l.event)) return undefined;
  const quiet = new Set<string>();
  if (failuresOnly) {
    for (const { event } of lines) {
      if (event?.Test && (event.Action === "pass" || event.Action === "skip")) quiet.add(testKey(event));
    }
  }
  const out: string[] = [];
  /** Each test's line so far, in the parts it arrived in: joining them per event would be quadratic. */
  const partial = new Map<string, string[]>();
  for (const { line, event } of lines) {
    if (!event) {
      if (!isBrokenEvent(line)) out.push(line);
      continue;
    }
    const key = testKey(event);
    if (!event.Output || quiet.has(key)) continue;
    const lines = event.Output.split("\n");
    const rest = lines.pop() as string;
    let pending = partial.get(key);
    if (!pending) partial.set(key, (pending = []));
    if (lines.length) {
      lines[0] = pending.join("") + lines[0];
      pending.length = 0;
      // Not `push(...lines)`: one output may hold more lines than a call takes arguments.
      for (const l of lines) out.push(l);
    }
    if (rest) pending.push(rest);
  }
  for (const pending of partial.values()) if (pending.length) out.push(pending.join(""));
  return out.join("\n");
}
