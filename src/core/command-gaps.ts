/**
 * Build commands that run, or are missing, and so can't give verify what it
 * needs, as the project's adapter judges them; `doctor` and verify's build
 * check warn about them.
 */

import type { Adapter, BuildGap, ProjectContext } from "./adapter.js";

export function buildGaps(adapter: Adapter, command: string | undefined, ctx: ProjectContext): BuildGap[] {
  return adapter.buildGaps?.(command, ctx) ?? [];
}
