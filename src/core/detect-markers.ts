/** How detection picks project directories from the marker files it finds (`/`-separated, relative). */

import path from "node:path";

const depth = (file: string) => file.split("/").length;

/** Markers whose directory isn't inside another marker's directory, one per directory. */
export function topmost(markers: string[]): string[] {
  const kept: string[] = [];
  for (const marker of [...markers].sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))) {
    const dir = path.posix.dirname(marker);
    const covered = kept.some((k) => {
      const parent = path.posix.dirname(k);
      return parent === "." || dir === parent || dir.startsWith(`${parent}/`);
    });
    if (!covered) kept.push(marker);
  }
  return kept;
}

/** The deepest directory containing every file. */
export function commonDir(files: string[]): string {
  const parts = files.map((f) => path.posix.dirname(f).split("/"));
  const common: string[] = [];
  for (let i = 0; parts.every((p) => i < p.length && p[i] === parts[0][i]); i++) common.push(parts[0][i]);
  return common.join("/") || ".";
}
