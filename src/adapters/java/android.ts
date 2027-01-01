/** Whether a Gradle build is Android's, which the default Java commands aren't made for. */

import path from "node:path";
import type { ReadText } from "../../core/file-text.js";
import { computeLexicalMask, LEX_CODE, LEX_COMMENT } from "../../core/scan.js";

/**
 * An Android plugin applied by id, or the Android Gradle plugin on the build's
 * classpath. A dependency that merely says `android` is neither.
 */
const APPLIES =
  /\b(?:id\s*(?:\(\s*)?["']com\.android\.|apply\s*(?:\(\s*)?plugin\s*[:=]\s*["']com\.android\.|classpath\s*(?:\(\s*)?["']com\.android\.tools\.build:gradle["':])/g;

const ALIAS = /\balias\s*\(\s*libs\.plugins\.([\w.]+)/g;

/** A line of `gradle/libs.versions.toml` that names an Android plugin, as `{ id = "…" }` or `"id:version"`. */
const CATALOG_PLUGIN = /^[^\S\n]*([\w-]+)[^\S\n]*=[^\S\n]*(?:\{[^}\n]*?\bid[^\S\n]*=[^\S\n]*)?["']com\.android\./gm;

/**
 * `buildFiles` are those of the build in `dir`, its root's and its modules'.
 * Comments and strings don't apply anything.
 */
export function isAndroidBuild(dir: string, buildFiles: string[], text: ReadText): boolean {
  const catalog = text(path.join(dir, "gradle", "libs.versions.toml")) ?? "";
  // The catalog's `android-application` is `libs.plugins.android.application` in a build file.
  const aliases = new Set([...catalog.matchAll(CATALOG_PLUGIN)].map((m) => m[1].replace(/[-_]/g, ".")));
  return buildFiles.some((file) => {
    const source = text(file);
    if (source === undefined) return false;
    const mask = computeLexicalMask(source, "slash");
    let plain = "";
    for (let i = 0; i < source.length; i++) plain += mask[i] === LEX_COMMENT && source[i] !== "\n" ? " " : source[i];
    const inCode = (m: RegExpMatchArray) => mask[m.index as number] === LEX_CODE;
    return (
      [...plain.matchAll(APPLIES)].some(inCode) ||
      [...plain.matchAll(ALIAS)].some((m) => inCode(m) && aliases.has(m[1]))
    );
  });
}
