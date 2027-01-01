import path from "node:path";
import type { ProjectContext } from "./adapter.js";
import {
  commentMaskFor,
  commentSyntax,
  computeCommentMask,
  computeLexicalMask,
  escapeRegExp,
  isKeyValueConfig,
  isTestPath,
  LEX_COMMENT,
  LEX_STRING,
} from "./scan.js";
import { SourceText } from "./source-text.js";

/** A direct mention of a flag in code. */
export interface Mention {
  project: string;
  /** Absolute file path. */
  file: string;
  /** 1-based line number. */
  line: number;
  /** The string literal's content, or the alias with whitespace removed (`FLAGS.newCheckout`). */
  token: string;
  kind: "literal" | "alias";
  isTest: boolean;
  /** An alias inside a comment (only with `comments: true`). */
  inComment: boolean;
  snippet: string;
  /** A literal in a `.json` file that is not a key set to true or false: it may name something else. */
  mayBeOther: boolean;
}

/** What follows the key of a boolean setting in JSON, comments removed. */
const BOOLEAN_VALUE = /^\s*:\s*"?(?:true|false)(?![\w-])/;
const JSON_COMMENT = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

/** `.json` files that a package manager or compiler owns: nothing in them configures a flag. */
const TOOL_JSON = /^(?:package|npm-shrinkwrap|composer|packages\.lock|[\w.-]*-lock|(?:ts|js)config[\w.-]*)\.json$/i;

/** Which projects have their `.json` files searched (`Adapter.searchesJson`). */
export type SearchesJson = (ctx: ProjectContext) => boolean;

const isSearchedJson = (file: string) => file.endsWith(".json") && !TOOL_JSON.test(path.basename(file));

/**
 * Find, in one pass per file, every string literal equal to one of
 * `literals` and every qualified name in `aliases` (`FLAGS.newCheckout`,
 * also inside `nameof(...)` or a longer chain). An alias followed by `(` is a
 * call of something else with the same name, never a use of a constant.
 * Comments and config (`.json`) files are skipped; with `comments: true`,
 * aliases inside comments (`<see cref="FeatureFlags.NewCheckout"/>`) are
 * returned too, marked `inComment`. With `json`, the `.json` files of those
 * projects are read too, as YAML is, and with `comments` a literal in one of
 * their comments counts as a comment mention. A file shared by two projects is reported
 * once, for the first.
 */
export function findMentions(
  projects: ProjectContext[],
  literals: string[],
  aliases: string[],
  options: { comments?: boolean; json?: SearchesJson } = {},
): Mention[] {
  const alternation = (keys: string[], toPattern: (key: string) => string) =>
    [...new Set(keys)]
      .sort((a, b) => b.length - a.length)
      .map(toPattern)
      .join("|");
  const parts: string[] = [];
  if (literals.length) parts.push(`(['"\`])(${alternation(literals, escapeRegExp)})\\1`);
  if (aliases.length) {
    const alias = alternation(aliases, (name) => name.split(".").map(escapeRegExp).join("\\s*\\.\\s*"));
    parts.push(`(?<![\\w$])(${alias})(?![\\w$])(?!\\s*\\()`);
  }
  if (parts.length === 0) return [];
  const pattern = new RegExp(parts.join("|"), "g");
  // Group numbers: literal quote/content are 1/2 when present; the alias group comes last.
  const literalGroup = literals.length ? 2 : -1;
  const aliasGroup = literals.length ? 3 : 1;

  const mentions: Mention[] = [];
  const seen = new Set<string>();
  for (const ctx of projects) {
    for (const file of ctx.files) {
      const json = file.endsWith(".json");
      if (seen.has(file) || (json && !(options.json?.(ctx) && isSearchedJson(file)))) continue;
      seen.add(file);
      const text = ctx.text(file);
      if (text === undefined) continue;
      pattern.lastIndex = 0;
      if (!pattern.test(text)) continue;
      pattern.lastIndex = 0; // matchAll starts from the regex's lastIndex
      const source = new SourceText(file, text);
      // JSON with comments (`//`, `/* */`) is read by many tools.
      const mask = json ? computeCommentMask(text) : commentMaskFor(file, text);
      const isTest = isTestPath(path.relative(ctx.root, file));
      for (const m of text.matchAll(pattern)) {
        const literal = literalGroup > 0 ? m[literalGroup] : undefined;
        const inComment = mask !== null && mask[m.index] === 0;
        if (inComment && (!options.comments || (literal !== undefined && !json))) continue;
        mentions.push({
          project: ctx.name,
          file,
          line: source.position(m.index).line,
          token: literal ?? m[aliasGroup].replace(/\s+/g, ""),
          kind: literal !== undefined ? "literal" : "alias",
          isTest,
          inComment,
          mayBeOther:
            json &&
            literal !== undefined &&
            !BOOLEAN_VALUE.test(
              text.slice(m.index + m[0].length, m.index + m[0].length + 200).replace(JSON_COMMENT, ""),
            ),
          snippet: source.snippet(m.index),
        });
      }
    }
  }
  return mentions;
}

/** A whole-word use of an identifier (see {@link findIdentifiers}). */
export interface IdentifierHit {
  project: string;
  /** Absolute file path. */
  file: string;
  /** 1-based line number. */
  line: number;
  token: string;
  inComment: boolean;
  /** The name is a `key:` / `key=` of a YAML, TOML, properties or `.env` file: a configured flag, not code. */
  isConfigKey: boolean;
}

/**
 * What may come before a key on its line: indentation, a YAML list `- `, `export `, a Quarkus profile
 * (`%dev.`), dotted parents (`features.`).
 */
const CONFIG_KEY_HEAD = /^[ \t]*(?:-[ \t]+)?(?:export[ \t]+)?(?:["']?%[\w-]+(?:,%?[\w-]+)*["']?\.)?(?:[\w-]+\.)*$/;
/** A quoted key with a Quarkus profile (`"%dev.features.x":`): the one string whose property name counts. */
const QUOTED_PROFILE_HEAD = /^[ \t]*["']%[\w-]+(?:,%?[\w-]+)*\.$/;
const QUOTED_KEY_TAIL = /^["'][ \t]*:(?=\s|$)/;
/** What follows a key in a key/value file: `:` and whitespace (YAML), or `=` but not `==`. */
const CONFIG_KEY_TAIL = /^[ \t]*(?::(?=\s|$)|=(?!=))/;

/**
 * No longer property name ends here: `billing.features.x` isn't `features.x`,
 * nor is `sub-features.x` or `a[0].features.x`. These before it still name the
 * same property: `-D` and `--` on a command line, Quarkus profiles (`%dev.`,
 * `%dev,test.`), `systemProp.` (gradle.properties), `env.`, a Helm `.Values.`
 * and the path of any item of a Helm `--set a=1,app.features.x=true`.
 */
const PROPERTY_START = `(?:${[
  "(?<![\\w$])(?<![\\w$.\\-\\]][.\\-])",
  "(?<=(?<![\\w$.\\-])(?:-D|--))",
  "(?<=%[\\w\\-]+(?:,%?[\\w\\-]+)*[\"']?\\.)",
  "(?<=(?<![\\w$.\\-\\]])(?:systemProp|env|(?:\\$?\\.)?Values)\\.)",
  // Bounded, so that a long dotted line stays linear.
  "(?<=--set(?:-string|-json|-literal)?[ \\t=]+[\"']?(?:\\S{0,300},)?(?:[\\w\\-[\\]]+\\.){1,12})",
].join("|")})`;

/**
 * Find every whole-word use of `names` (calls included, unlike aliases in
 * {@link findMentions}), skipping string literals. Uses in comments are
 * returned marked `inComment`. Config (`.json`) files are skipped. A file
 * shared by two projects is reported once, for the first.
 *
 * `configPaths` are .NET configuration paths (`FeatureManagement__NewCheckout`
 * environment variables, `FeatureManagement:NewCheckout` keys), matched in the
 * same pass: ignoring case, as .NET configuration does, inside strings and
 * `launchSettings.json` too, and before a deeper `__Section`. Other `.json`
 * files are only read for these paths, and only in the projects `json` picks.
 *
 * `properties` are those names and paths that are a whole dotted property name
 * (Spring's `features.x=true`): a longer one ending in it is another's.
 */
export function findIdentifiers(
  projects: ProjectContext[],
  names: string[],
  configPaths: string[] = [],
  options: { json?: SearchesJson; properties?: ReadonlySet<string> } = {},
): IdentifierHit[] {
  const alternation = (list: string[], toPattern: (name: string) => string) =>
    [...new Set(list)]
      .sort((a, b) => b.length - a.length)
      .map(toPattern)
      .join("|");
  /** Paths first: inside a string a name doesn't count, but `name=true` there does. */
  const branches = (pick: (entry: string) => boolean, groups: { path: string; name: string }) => {
    const paths = configPaths.filter(pick);
    const own = names.filter(pick);
    return [
      paths.length ? `(?<${groups.path}>${alternation(paths, caseInsensitivePattern)})(?!(?!__)[\\w$])` : "",
      own.length ? `(?<${groups.name}>${alternation(own, escapeRegExp)})(?![\\w$])` : "",
    ]
      .filter(Boolean)
      .join("|");
  };
  const isProperty = (entry: string) => options.properties?.has(entry) ?? false;
  const whole = branches(isProperty, { path: "property", name: "dotted" });
  const other = branches((entry) => !isProperty(entry), { path: "path", name: "name" });
  const either = [whole && `${PROPERTY_START}(?:${whole})`, other && `(?<![\\w$])(?:${other})`].filter(Boolean);
  if (either.length === 0) return [];
  const pattern = new RegExp(either.join("|"), "g");
  const hits: IdentifierHit[] = [];
  const seen = new Set<string>();
  for (const ctx of projects) {
    for (const file of ctx.files) {
      const json = file.endsWith(".json");
      // Elsewhere, of the `.json` files only launchSettings.json sets environment variables.
      const searched = json && options.json?.(ctx) && isSearchedJson(file);
      if (seen.has(file) || (json && (configPaths.length === 0 || !(searched || isLaunchSettings(file))))) continue;
      seen.add(file);
      const text = ctx.text(file);
      if (text === undefined) continue;
      pattern.lastIndex = 0;
      if (!pattern.test(text)) continue;
      pattern.lastIndex = 0;
      const keyValue = isKeyValueConfig(file);
      const syntax = searched && !isLaunchSettings(file) ? "slash" : commentSyntax(file);
      const mask = syntax ? computeLexicalMask(text, syntax) : null;
      const source = new SourceText(file, text);
      for (const m of text.matchAll(pattern)) {
        const isPath = m.groups?.path !== undefined || m.groups?.property !== undefined;
        const cls = mask ? mask[m.index] : 0;
        const end = m.index + m[0].length;
        const head = text.slice(text.lastIndexOf("\n", m.index - 1) + 1, m.index);
        const profileKey =
          keyValue && QUOTED_PROFILE_HEAD.test(head) && QUOTED_KEY_TAIL.test(text.slice(end, end + 80));
        if (!isPath && (json || (cls === LEX_STRING && !profileKey))) continue;
        hits.push({
          project: ctx.name,
          file,
          line: source.position(m.index).line,
          token: m[0],
          inComment: cls === LEX_COMMENT,
          isConfigKey:
            profileKey || (keyValue && CONFIG_KEY_HEAD.test(head) && CONFIG_KEY_TAIL.test(text.slice(end, end + 80))),
        });
      }
    }
  }
  return hits;
}

const isLaunchSettings = (file: string) => path.basename(file) === "launchSettings.json";

/** `name` as a regex source that matches it in any letter case (`[fF][eE]...`). */
function caseInsensitivePattern(name: string): string {
  return [...name]
    .map((c) => (c.toLowerCase() === c.toUpperCase() ? escapeRegExp(c) : `[${c.toLowerCase()}${c.toUpperCase()}]`))
    .join("");
}
