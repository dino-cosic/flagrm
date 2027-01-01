/**
 * How Spring applications declare and configure flags: `@ConditionalOnProperty` and
 * `@ConditionalOnBooleanProperty` keys, boolean `@Value` placeholders, and boolean settings of `application*`
 * and `bootstrap*` files under a features or toggles section.
 */

import path from "node:path";
import { type Document, isAlias, isMap, isScalar, parseAllDocuments } from "yaml";
import { SourceText } from "../../core/source-text.js";
import type { ConfigState, FlagCandidate } from "../../core/types.js";
import { annotations, type JavaSource, javaSource, literal, literals } from "./source.js";

const CONFIG_FILE = /^(?:application|bootstrap)(.*)\.(ya?ml|properties)$/i;
const SECTION = /^(features?|feature-?flags?|toggles?)$/i;

/** `new-checkout` of `features.new-checkout` or `app.toggles.new-checkout`. */
export function sectionFlag(key: string): string | undefined {
  const [name, section] = key.split(".").reverse();
  return section && SECTION.test(section) ? name : undefined;
}
const BOOLEAN = /^(?:true|false|on|off|yes|no)$/i;
const PLACEHOLDER = /^\$\{([^:{}]+)(?::([\s\S]*))?\}$/;
/** Far more settings than a real file has; aliases of aliases double with every level. */
const MAX_SETTINGS = 10_000;
/** No Spring file is this long, and the parser takes seconds on a broken one: its lines alone are read. */
const MAX_PARSED = 2_000_000;
/** How deep a one-line flow map is followed. */
const MAX_FLOW_DEPTH = 20;

/** How far past an annotation its field or parameter is looked for. */
const DECLARATION_WITHIN = 500;

/** A `@Value` whose whole string is one placeholder. */
export interface ValuePlaceholder {
  key: string;
  /** Whether its default or the annotated type says it is a flag. */
  isBoolean: boolean;
  /** The annotated field or parameter. */
  name?: string;
  index: number;
}

/** The type and name that follow an annotation, past other annotations and modifiers. */
const DECLARED =
  /^\s*(?:(?:@\s*[\w$.]+(?:\s*\([^()]*\))?|private|protected|public|static|final|transient|volatile)\s+)*([\w$.]+)\s+([\w$]+)/;

export function valuePlaceholders(source: JavaSource): ValuePlaceholder[] {
  const out: ValuePlaceholder[] = [];
  for (const a of annotations(source, ["Value"])) {
    const value = literal(a.args.get("value") ?? "");
    const [, key, fallback] = (value !== undefined && PLACEHOLDER.exec(value)) || [];
    if (!key) continue;
    const [, type, name] = DECLARED.exec(source.plain.slice(a.end, a.end + DECLARATION_WITHIN)) ?? [];
    const isBoolean = /^(?:(?:java\.lang\.)?Boolean|boolean)$/.test(type ?? "") || BOOLEAN.test(fallback?.trim() ?? "");
    out.push({ key: key.trim(), isBoolean, name, index: a.index });
  }
  return out;
}

export function discoverSpring(text: string, file: string, project: string, attributes: string[]): FlagCandidate[] {
  if (file.endsWith(".java")) return discoverAnnotations(text, file, project, attributes);
  const config = CONFIG_FILE.exec(path.basename(file));
  if (!config) return [];
  const [, suffix, extension] = config;
  const environment = suffix.replace(/^[-_.]/, "") || "default";
  const source = new SourceText(file, text);
  const out = new Map<string, FlagCandidate>();
  const settings = extension.toLowerCase() === "properties" ? properties(text) : yaml(text);
  for (const { key, value, index } of settings) {
    const state = flagState(value);
    if (!state || !key.split(".").some((segment) => SECTION.test(segment))) continue;
    const line = source.position(index).line;
    out.set(`${line}:${key}`, { flag: key, project, source: "config", file, line, environment, state });
  }
  return [...out.values()];
}

function discoverAnnotations(text: string, file: string, project: string, attributes: string[]): FlagCandidate[] {
  const source = javaSource(text);
  const lines = new SourceText(file, text);
  const candidate = (flag: string, index: number): FlagCandidate => ({
    flag,
    project,
    source: "attribute",
    file,
    line: lines.position(index).line,
  });
  const out: FlagCandidate[] = [];
  for (const a of annotations(source, attributes)) {
    const names = literals(a.args.get("name") ?? a.args.get("value"));
    const written = a.args.get("prefix");
    const prefix = written === undefined ? "" : literal(written);
    // A prefix from a constant: the whole key can't be told.
    if (prefix === undefined) continue;
    const head = prefix && !prefix.endsWith(".") ? `${prefix}.` : prefix;
    out.push(...names.map((name) => candidate(`${head}${name}`, a.index)));
  }
  for (const v of valuePlaceholders(source)) if (v.isBoolean) out.push(candidate(v.key, v.index));
  return out;
}

/** The state a setting's value gives a flag, or undefined when it isn't boolean. */
function flagState(value: unknown): ConfigState | undefined {
  if (typeof value === "boolean") return value ? "on" : "off";
  if (typeof value !== "string") return undefined;
  if (BOOLEAN.test(value)) return /^(?:true|on|yes)$/i.test(value) ? "on" : "off";
  const placeholder = PLACEHOLDER.exec(value);
  // Without a default the environment decides, and only a flag would be asked for there.
  const fallback = placeholder?.[2]?.trim();
  return placeholder && (fallback === undefined || BOOLEAN.test(fallback)) ? "unknown" : undefined;
}

interface Setting {
  /** The flattened key, `features.new-checkout`. */
  key: string;
  value: unknown;
  index: number;
}

function properties(text: string): Setting[] {
  const out: Setting[] = [];
  for (const m of text.matchAll(/^[ \t]*(?![#!])((?:\\.|[^=:\s\\])+)[ \t]*[=: \t][ \t]*(.*)$/gm)) {
    out.push({ key: m[1].replace(/\\(.)/g, "$1"), value: m[2].trim(), index: m.index });
  }
  return out;
}

/**
 * Read as YAML 1.1, as Spring does (`on` is a boolean). A file with errors,
 * such as an unquoted `@project.version@`, keeps what the parser recovered,
 * and its lines are read too: after an error the parser may have swallowed or
 * moved the settings below. So are the lines of a file whose aliases expand
 * too far to walk.
 */
function yaml(text: string): Setting[] {
  if (text.length > MAX_PARSED) return yamlLines(text);
  const out: Setting[] = [];
  let broken = false;
  try {
    // Both options off keep a large or broken file quick: each is quadratic. A repeated key is listed twice.
    const options = { version: "1.1", uniqueKeys: false, prettyErrors: false } as const;
    for (const doc of parseAllDocuments(text, options) as Document[]) {
      broken ||= doc.errors.length > 0;
      const budget = { left: MAX_SETTINGS };
      walk(doc, doc.contents, [], out, new Set(), budget);
      broken ||= budget.left < 0;
    }
  } catch {
    broken = true;
  }
  return broken ? out.concat(yamlLines(text)) : out;
}

function walk(
  doc: Document,
  node: unknown,
  keys: string[],
  out: Setting[],
  open: Set<unknown>,
  budget: { left: number },
): void {
  const target = isAlias(node) ? node.resolve(doc) : node;
  // `open` holds the maps above this one: an alias to one of them would never end.
  if (!isMap(target) || open.has(target)) return;
  open.add(target);
  for (const { key, value } of target.items) {
    if (--budget.left < 0) break;
    const name = isScalar(key) ? (typeof key.value === "symbol" ? "<<" : String(key.value)) : undefined;
    if (name === undefined) continue;
    const scalar = isAlias(value) ? value.resolve(doc) : value;
    if (isScalar(scalar)) {
      const index = isScalar(key) ? (key.range?.[0] ?? 0) : 0;
      out.push({ key: [...keys, name].join("."), value: scalar.value, index });
    } else walk(doc, value, name === "<<" ? keys : [...keys, name], out, open, budget);
  }
  open.delete(target);
}

/** The entries of `{a: true, b: {c: off}}`, a flow map written on one line, under `keys`. */
function flowEntries(text: string, keys: string[], index: number, out: Setting[]): void {
  const outer: string[][] = [];
  let prefix = keys;
  let key: string | undefined;
  let value: string | undefined;
  const flush = () => {
    if (key !== undefined && value !== undefined) out.push({ key: [...prefix, key].join("."), value, index });
    key = value = undefined;
  };
  for (const [token] of text.matchAll(/"[^"]*"|'[^']*'|\$\{[^{}]*\}|[{},]|:(?!\S)|(?:[^{},:"'\s]|:(?=\S))+/g)) {
    if (token === "{") {
      if (outer.length === MAX_FLOW_DEPTH) return;
      outer.push(prefix);
      if (key !== undefined) prefix = [...prefix, key];
      key = value = undefined;
    } else if (token === "}" || token === ",") {
      flush();
      if (token === "}") prefix = outer.pop() ?? keys;
    } else if (token === ":") {
      key = value;
      value = undefined;
    } else value = token.replace(/^(["'])(.*)\1$/, "$2");
  }
}

/** `key: value` lines under their less indented keys, and one-line flow maps. */
function yamlLines(text: string): Setting[] {
  const out: Setting[] = [];
  const parents: Array<{ indent: number; key: string }> = [];
  let index = 0;
  for (const line of text.split("\n")) {
    const at = index;
    index += line.length + 1;
    if (/^---/.test(line)) parents.length = 0;
    const m = /^([ \t]*)(["']?)([\w.-]+)\2[ \t]*:(?:[ \t]+(.*))?$/.exec(line.trimEnd());
    if (!m) continue;
    const [, indent, , key, rest = ""] = m;
    while (parents.length && parents[parents.length - 1].indent >= indent.length) parents.pop();
    const value = rest
      .replace(/(^|\s)#.*$/, "")
      .trim()
      .replace(/^(["'])(.*)\1$/, "$2");
    const path = [...parents.map((p) => p.key), key];
    if (value.startsWith("{")) flowEntries(value, path, at, out);
    else if (value) out.push({ key: path.join("."), value, index: at });
    else parents.push({ indent: indent.length, key });
  }
  return out;
}
