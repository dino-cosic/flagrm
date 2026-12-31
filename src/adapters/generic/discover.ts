import type { ProjectContext } from "../../core/adapter.js";
import { discoverInText } from "../../core/discover.js";
import { LEX_CODE, LEX_COMMENT, LEX_STRING } from "../../core/scan.js";
import { SourceText } from "../../core/source-text.js";
import { bracketPairs, lineLiterals, literalReader } from "../../core/text-utils.js";
import type { FlagCandidate } from "../../core/types.js";
import { declaredName, evalCallPattern, isConfigFile, lexicalMask } from "./text.js";

/** A string literal that could hold a flag name. */
const FLAG_LIKE_LITERAL = /(['"`])([\w.:/-]{1,100})\1/g;

/**
 * Candidate flags for `flagrm list` in any language:
 * - `eval`: the first string literal passed to a configured eval method;
 * - `constant`: a `NAME = "flag"` declaration whose name is passed to one
 *   (`IsEnabled(ctx, flags.NewCheckout)`);
 * - `config`: `FeatureManagement` keys in `.json` files.
 */
export function discoverGeneric(ctx: ProjectContext): FlagCandidate[] {
  const out: FlagCandidate[] = [];
  const pattern = evalCallPattern(ctx.project.methods);
  const declared = new Map<string, Array<{ value: string; file: string; line: number }>>();
  const passed = new Set<string>();

  for (const file of ctx.files) {
    const text = ctx.text(file);
    if (text === undefined) continue;
    if (file.endsWith(".json")) {
      out.push(...discoverInText(text, file, ctx.name, { evalMethods: [], attributes: [] }));
      continue;
    }
    if (isConfigFile(file)) continue;
    const mask = lexicalMask(file, text);
    const source = new SourceText(file, text);

    for (const m of text.matchAll(FLAG_LIKE_LITERAL)) {
      if (mask && mask[m.index] !== LEX_STRING) continue;
      const decl = declaredName(text, m.index, file);
      if (!decl) continue;
      const list = declared.get(decl.name) ?? [];
      list.push({ value: m[2], file, line: source.position(decl.start).line });
      declared.set(decl.name, list);
    }

    if (!pattern) continue;
    const code = mask ? mask.map((c) => (c === LEX_CODE ? 1 : 0)) : new Uint8Array(text.length).fill(1);
    const pairs = bracketPairs(text, code);
    const literalAfter = literalFinder(text, mask);
    let lineEnd = -1;
    /** Up to where identifiers were collected: a nested call's arguments are already in the outer one's. */
    let collected = 0;
    for (const m of text.matchAll(pattern)) {
      if (!code[m.index]) continue;
      const open = m.index + m[0].length - 1;
      let end = pairs[open];
      if (end === -1) {
        if (lineEnd < open) {
          const next = text.indexOf("\n", open);
          lineEnd = next !== -1 ? next : text.length;
        }
        end = lineEnd;
      }
      const literal = literalAfter(open + 1);
      if (literal && literal.end <= end) {
        out.push({
          flag: literal.content,
          project: ctx.name,
          source: "eval",
          file,
          line: source.position(literal.index).line,
        });
      }
      const from = Math.max(open + 1, collected);
      if (from >= end) continue;
      collected = end;
      for (const id of withoutLiterals(text.slice(from, end)).matchAll(/[A-Za-z_$][\w$]*/g)) passed.add(id[0]);
    }
  }

  for (const name of passed) {
    for (const d of declared.get(name) ?? []) {
      out.push({
        flag: d.value,
        project: ctx.name,
        source: "constant",
        file: d.file,
        line: d.line,
        symbol: name,
        symbolKind: "const",
      });
    }
  }
  return out;
}

/** The first string literal at or after an offset, for ascending offsets, without reading any part twice. */
function literalFinder(
  text: string,
  mask: Uint8Array | null,
): (from: number) => { index: number; content: string; end: number } | undefined {
  const read = literalReader(text, "line");
  const quote = /["'`]/g;
  let found: { index: number; content: string; end: number } | undefined;
  let exhausted = false;
  return (from) => {
    if (exhausted || (found && found.index >= from)) return found;
    found = undefined;
    quote.lastIndex = from;
    for (let m = quote.exec(text); m && !found; m = quote.exec(text)) {
      // An apostrophe in a comment opens nothing.
      const literal = mask?.[m.index] === LEX_COMMENT ? undefined : read(m.index);
      if (literal) found = { index: m.index, ...literal };
    }
    exhausted = !found;
    return found;
  };
}

function withoutLiterals(text: string): string {
  let out = "";
  let at = 0;
  for (const { index, content } of lineLiterals(text)) {
    out += text.slice(at, index);
    at = index + content.length + 2;
  }
  return out + text.slice(at);
}
