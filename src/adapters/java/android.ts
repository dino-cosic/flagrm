/**
 * Which Gradle builds are Android's and nothing else, which the default Java
 * commands aren't made for. In doubt a build is not: a java project whose
 * commands fail is seen, a Java module that no project holds passes `verify`.
 */

import path from "node:path";
import type { ReadText } from "../../core/file-text.js";
import { computeLexicalMask, LEX_CODE, LEX_COMMENT } from "../../core/scan.js";
import { bracketPairs } from "../../core/text-utils.js";

/** Plugins that make Java or Kotlin run on the JVM. */
const JVM = new Set([
  "java",
  "java-library",
  "application",
  "war",
  "groovy",
  "kotlin",
  "org.springframework.boot",
  "org.jetbrains.kotlin.jvm",
]);

/** Plugins of a build that only builds plugins for another one, such as `build-logic`. */
const PLUGIN_BUILD = new Set(["kotlin-dsl", "java-gradle-plugin", "groovy-gradle-plugin"]);

/** `id "x"`, `apply plugin: "x"` and `alias(libs.plugins.x)`, wherever they are written. */
const APPLICATION =
  /\b(?:(?:id|apply\s*(?:\(\s*)?plugin\s*[:=])\s*(?:\(\s*)?["']([\w.-]+)["']|alias\s*\(\s*libs\.plugins\.([\w.]+))/g;

/** In a `plugins` block: `kotlin("jvm")`, or a name alone (`java`, `` `java-library` ``). */
const IN_BLOCK =
  /\bkotlin\s*(?:\(\s*)?["']([\w.-]+)["']|(?<=[{;\n][^\S\n]*)(?:`([\w.-]+)`|([A-Za-z][\w-]*))(?=[^\S\n]*(?:[;}\n]|$|version\b|apply\b))/g;

const ANDROID_CLASSPATH = /\bclasspath\s*(?:\(\s*)?["']com\.android\.tools\.build:gradle["':]/g;

const APPLY_FALSE = /\bapply\s*(?:\(\s*)?false\b/;

/** A line of the catalog's `[plugins]`, as `{ id = "…" }` or `"id:version"`. */
const CATALOG_PLUGIN = /^[^\S\n]*([\w-]+)[^\S\n]*=[^\S\n]*(?:\{[^}\n]*?\bid[^\S\n]*=[^\S\n]*)?["']([\w.-]+)/gm;

interface Plugin {
  id: string;
  /** False with `apply false`, which only declares the version. */
  applied: boolean;
}

/** The plugin ids of `gradle/libs.versions.toml` by how a build file names them: `a-b` is `libs.plugins.a.b`. */
function catalogPlugins(toml: string): Map<string, string> {
  const start = /^[^\S\n]*\[plugins\]/m.exec(toml);
  if (!start) return new Map();
  const rest = toml.slice(start.index + start[0].length);
  const section = rest.slice(0, /^[^\S\n]*\[/m.exec(rest)?.index ?? rest.length);
  return new Map([...section.matchAll(CATALOG_PLUGIN)].map((m) => [m[1].replace(/[-_]/g, "."), m[2]]));
}

/** What a build file applies or declares; comments and strings do neither. */
function readBuildFile(source: string, catalog: Map<string, string>) {
  const mask = computeLexicalMask(source, "slash");
  let plain = "";
  for (let i = 0; i < source.length; i++) plain += mask[i] === LEX_COMMENT && source[i] !== "\n" ? " " : source[i];
  const inCode = (index: number) => mask[index] === LEX_CODE;

  const found: Array<{ index: number; id: string }> = [];
  for (const m of plain.matchAll(APPLICATION)) {
    if (inCode(m.index)) found.push({ index: m.index, id: m[1] ?? catalog.get(m[2]) ?? m[2] });
  }
  const pairs = bracketPairs(
    source,
    mask.map((c) => (c === LEX_CODE ? 1 : 0)),
  );
  let read = 0;
  for (const m of plain.matchAll(/\bplugins\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    const close = pairs[open];
    // A block inside one already read is part of it.
    if (!inCode(m.index) || open < read || close === -1) continue;
    read = close;
    for (const n of plain.slice(open, close + 1).matchAll(IN_BLOCK)) {
      const name = n[1] ? `org.jetbrains.kotlin.${n[1]}` : (n[2] ?? n[3]);
      // A backtick name is a string to the lexer.
      if (n[2] || inCode(open + n.index)) found.push({ index: open + n.index, id: name });
    }
  }

  // `apply false` holds for its statement; each statement is looked at once.
  found.sort((a, b) => a.index - b.index);
  const separator = /[;\n]/g;
  let end = -1;
  let applied = true;
  const plugins: Plugin[] = found.map(({ index, id }) => {
    if (index > end) {
      separator.lastIndex = index;
      end = separator.exec(plain)?.index ?? plain.length;
      applied = !APPLY_FALSE.test(plain.slice(index, end));
    }
    return { id, applied };
  });
  const classpath = [...plain.matchAll(ANDROID_CLASSPATH)].some((m) => inCode(m.index));
  return { plugins, classpath };
}

const isAndroid = (id: string) => id.startsWith("com.android.");

/**
 * `buildFiles` are those of the build in `dir`, its root's and its modules',
 * without those of builds of their own. It is Android's when a file names an
 * Android plugin, no file applies a JVM plugin, and no module applies only
 * plugins that say neither, as a convention plugin may be a JVM one.
 * `below` an Android build, a build of Gradle plugins is its tooling.
 */
export function isAndroidBuild(dir: string, buildFiles: string[], text: ReadText, below = false): boolean {
  const catalog = catalogPlugins(text(path.join(dir, "gradle", "libs.versions.toml")) ?? "");
  let android = false;
  let pluginBuild = false;
  for (const file of buildFiles) {
    const [top, ...deeper] = path.relative(dir, file).split(path.sep);
    // `buildSrc` is the build's tooling, not a module.
    if (top === "buildSrc") continue;
    const source = text(file);
    if (source === undefined) return false;
    const { plugins, classpath } = readBuildFile(source, catalog);
    const applied = plugins.filter((p) => p.applied).map((p) => p.id);
    if (below && applied.some((id) => PLUGIN_BUILD.has(id))) {
      pluginBuild = true;
      continue;
    }
    if (applied.some((id) => JVM.has(id))) return false;
    const isModule = deeper.length > 0 && !path.basename(file).startsWith("settings.");
    if (isModule && applied.length > 0 && !applied.some(isAndroid)) return false;
    android ||= classpath || plugins.some((p) => isAndroid(p.id));
  }
  return android || pluginBuild;
}
