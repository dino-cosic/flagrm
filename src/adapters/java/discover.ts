/** Java flag discovery: what every stack has, enum members, and Spring. */

import type { ProjectContext } from "../../core/adapter.js";
import { camelKey } from "../../core/flag-words.js";
import { SourceText } from "../../core/source-text.js";
import { bracketPairs } from "../../core/text-utils.js";
import type { FlagCandidate } from "../../core/types.js";
import { discoverGeneric } from "../generic/discover.js";
import { argumentsOf, javaSource, literal } from "./source.js";
import { discoverSpring } from "./spring.js";

const FLAG_ENUM = /\benum\s+([\w$]*(?:[Ff]lag|[Ff]eature|[Tt]oggle|FLAG|FEATURE|TOGGLE)[\w$]*)/g;
/** What tells an enum's constants apart: annotations, names, brackets and separators. */
const CONSTANT_TOKEN = /@\s*[\w$.]+|[\w$]+|[()[\]{},;]/g;
interface Constant {
  name: string;
  key?: string;
  index: number;
}

/** What a flag's key looks like: `new-checkout`, `features.new_checkout`, not a sentence. */
const KEY_LIKE = /^(?=[^A-Za-z]*[A-Za-z])[A-Za-z0-9]+(?:[._:-][A-Za-z0-9]+)*$/;

/** A value or a ticket, never a constant's key. */
const NOT_A_KEY = /^(?:true|false|on|off|yes|no|null|none|default|enabled|disabled)$/i;
const TICKET = /^[A-Z][A-Z0-9]*-\d+$/;

/**
 * The key among a constant's string arguments: the only one that looks like a
 * key, or of several the only one with the words of the constant's name.
 */
function constantKey(args: string[], name: string): string | undefined {
  const keys = args
    .map(literal)
    .filter((key): key is string => key !== undefined && KEY_LIKE.test(key))
    .filter((key) => !NOT_A_KEY.test(key) && !TICKET.test(key));
  if (keys.length < 2) return keys[0];
  const own = camelKey(name);
  const named = keys.filter((key) => camelKey(key) === own || camelKey(key.slice(key.lastIndexOf(".") + 1)) === own);
  return named.length === 1 ? named[0] : undefined;
}

export function discoverJavaFlags(ctx: ProjectContext): FlagCandidate[] {
  const out = discoverGeneric(ctx);
  for (const file of ctx.files) {
    const text = ctx.text(file);
    if (text === undefined) continue;
    // One at a time: a file can hold more flags than a call takes arguments.
    if (file.endsWith(".java")) for (const c of enumFlags(text, file, ctx.name)) out.push(c);
    for (const c of discoverSpring(text, file, ctx.name, ctx.project.attributes)) out.push(c);
  }
  return out;
}

/**
 * The constants of an enum named like a flag, feature or toggle; its fields and
 * methods are not. A constant's flag is its key (`NEW_CHECKOUT("new-checkout")`)
 * where it has one, otherwise its name.
 */
function enumFlags(text: string, file: string, project: string): FlagCandidate[] {
  const source = javaSource(text);
  const { code, plain } = source;
  const pairs = bracketPairs(plain, code);
  const lines = new SourceText(file, text);
  const out: FlagCandidate[] = [];
  /** The next `{`, kept so that declarations without one don't each search for it. */
  let open = -1;
  for (const m of plain.matchAll(FLAG_ENUM)) {
    if (open < m.index) open = plain.indexOf("{", m.index + m[0].length);
    if (open === -1) break;
    const close = pairs[open];
    let expected = true;
    const constants: Constant[] = [];
    /** The constant whose arguments may follow. */
    let last: Constant | undefined;
    const tokens = new RegExp(CONSTANT_TOKEN);
    tokens.lastIndex = open + 1;
    for (let t = tokens.exec(plain); t && t.index < close; t = tokens.exec(plain)) {
      const [token] = t;
      // The constants end here.
      if (token === ";") break;
      const constant = last;
      last = undefined;
      if (token === ",") expected = true;
      else if ("([{".includes(token)) {
        const end = pairs[t.index];
        if (end === -1) break;
        if (token === "(" && constant) constant.key = constantKey(argumentsOf(source, t.index, end), constant.name);
        tokens.lastIndex = end + 1;
      } else if (expected && /^[\w$]/.test(token)) {
        last = { name: token, index: t.index };
        constants.push(last);
        expected = false;
      }
    }
    // A string that several constants share is something else, such as their owner.
    const uses = new Map<string, number>();
    for (const { key } of constants) if (key) uses.set(key, (uses.get(key) ?? 0) + 1);
    for (const { name, key, index } of constants) {
      const keyed = key !== undefined && key !== name && uses.get(key) === 1;
      out.push({
        flag: keyed ? key : name,
        ...(keyed ? { constantName: name } : {}),
        project,
        source: "constant",
        file,
        line: lines.position(index).line,
        symbol: `${m[1]}.${name}`,
        symbolKind: "enum-member",
      });
    }
  }
  return out;
}
