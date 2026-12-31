/**
 * Text utilities shared by discovery and scanning: line endings and bracket
 * matching. Masks are in scan.ts, offset-to-line lookup in source-text.ts.
 */

/** Strip `\r` before `\n` so downstream logic can assume bare `\n`. */
export function toLf(text: string): string {
  return text.includes("\r\n") ? text.replace(/\r\n/g, "\n") : text;
}

/**
 * Find the index of the bracket matching the one at `openIndex`.
 * Only characters where mask[i] === 1 are considered. Returns -1 when unbalanced.
 */
export function matchBracket(text: string, mask: Uint8Array, openIndex: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    if (!mask[i]) continue;
    if (text[i] === open) depth++;
    else if (text[i] === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Every `()`, `[]` and `{}` pair in one pass: the index of the matching bracket
 * at each opening and closing one, -1 elsewhere and where unbalanced. Each kind
 * pairs as {@link matchBracket} pairs it; use this where there are many to find,
 * since that one reads to the end of the text for each unbalanced bracket.
 */
export function bracketPairs(text: string, mask: Uint8Array): Int32Array {
  const pairs = new Int32Array(text.length).fill(-1);
  const round: number[] = [];
  const square: number[] = [];
  const curly: number[] = [];
  const close = (open: number | undefined, at: number) => {
    if (open === undefined) return;
    pairs[open] = at;
    pairs[at] = open;
  };
  for (let i = 0; i < text.length; i++) {
    if (!mask[i]) continue;
    const c = text[i];
    if (c === "(") round.push(i);
    else if (c === "[") square.push(i);
    else if (c === "{") curly.push(i);
    else if (c === ")") close(round.pop(), i);
    else if (c === "]") close(square.pop(), i);
    else if (c === "}") close(curly.pop(), i);
  }
  return pairs;
}

/** A string literal's characters between its quotes, escapes allowed, up to where it closes or can't go on. */
const LITERAL_BODY: Record<"line" | "any", Record<string, RegExp>> = {
  line: {
    '"': /[^"\\\n]*(?:\\.[^"\\\n]*)*/y,
    "'": /[^'\\\n]*(?:\\.[^'\\\n]*)*/y,
    "`": /[^`\\\n]*(?:\\.[^`\\\n]*)*/y,
  },
  any: { '"': /[^"\\]*(?:\\.[^"\\]*)*/y, "'": /[^'\\]*(?:\\.[^'\\]*)*/y, "`": /[^`\\]*(?:\\.[^`\\]*)*/y },
};

/**
 * Reads the string literal whose opening quote is at `at`, for ascending `at`:
 * its content and the offset after it, or undefined when it doesn't close. A
 * quote inside a literal that didn't close is an escaped one, which can't close
 * either, so it isn't read again.
 */
export function literalReader(
  text: string,
  lines: "line" | "any",
): (at: number) => { content: string; end: number } | undefined {
  const unclosed: Record<string, number> = {};
  return (at) => {
    const quote = text[at];
    const body = LITERAL_BODY[lines][quote];
    if (!body || at < (unclosed[quote] ?? 0)) return undefined;
    body.lastIndex = at + 1;
    body.exec(text);
    const stop = body.lastIndex;
    if (text[stop] !== quote) {
      unclosed[quote] = stop;
      return undefined;
    }
    return { content: text.slice(at + 1, stop), end: stop + 1 };
  };
}

/** The literals opened by a quote in `quotes` (a global regex) that close on their line, left to right. */
export function* lineLiterals(text: string, quotes = /["'`]/g): Generator<{ index: number; content: string }> {
  const read = literalReader(text, "line");
  const next = new RegExp(quotes);
  for (let m = next.exec(text); m; m = next.exec(text)) {
    const literal = read(m.index);
    if (!literal) continue;
    yield { index: m.index, content: literal.content };
    next.lastIndex = literal.end;
  }
}

/**
 * Reads the template literal whose backtick is at `at`, for ascending `at`: the
 * offset after it, undefined when none opens there or it doesn't close. Its
 * `${…}` may hold strings, comments and templates of their own, which
 * `computeLexicalMask` doesn't follow. Each character is read once: every
 * template met on the way is remembered.
 */
export function templateReader(text: string): (at: number) => number | undefined {
  const ends = new Map<number, number>();
  const literal = literalReader(text, "line");
  let read = 0;
  const scan = (start: number) => {
    // The open templates, by their backtick, and the holes in them, by the depth of their braces.
    const open: Array<{ template: number } | { braces: number }> = [{ template: start }];
    let i = start + 1;
    while (open.length && i < text.length) {
      const top = open[open.length - 1];
      const c = text[i];
      if ("template" in top) {
        if (c === "\\") i += 2;
        else if (c === "`") {
          ends.set(top.template, ++i);
          open.pop();
        } else if (c === "$" && text[i + 1] === "{") {
          open.push({ braces: 0 });
          i += 2;
        } else i++;
      } else if (c === "`") open.push({ template: i++ });
      else if (c === '"' || c === "'") i = literal(i)?.end ?? i + 1;
      else if (c === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        i = end === -1 ? text.length : end + 2;
      } else if (c === "/" && text[i + 1] === "/" && text[i - 1] !== "\\") {
        // Not a comment after `\`: that is the end of a regex such as `/\//g`.
        const end = text.indexOf("\n", i);
        i = end === -1 ? text.length : end;
      } else {
        if (c === "{") top.braces++;
        else if (c === "}" && top.braces-- === 0) open.pop();
        i++;
      }
    }
    read = i;
  };
  return (at) => {
    if (at >= read && text[at] === "`") scan(at);
    return ends.get(at);
  };
}
