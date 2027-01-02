/**
 * Whether the name given to `flagrm baseline` is a flag of the projects at all.
 * A mistyped one is found nowhere, so nothing of it can be left after the
 * removal and `verify` would pass.
 */

import type { Workspace } from "./adapter.js";
import { FEATURE_MANAGEMENT_SECTION } from "./discover.js";
import { camelKey } from "./flag-words.js";

import { escapeRegExp } from "./scan.js";
import { closestNames, normalizeName } from "./stale.js";
import type { ListReport, UnknownFlag } from "./types.js";

/**
 * Why `flag` looks like no flag of `projects`; undefined when discovery knows
 * it or a file holds its name, since discovery doesn't know every way to read
 * a flag.
 */
export function unknownFlag(
  projects: Workspace,
  { flags, candidates }: Pick<ListReport, "flags" | "candidates">,
  flag: string,
): UnknownFlag | undefined {
  const keys = projects.flatMap(({ adapter }) => adapter.configKeys?.(flag) ?? []);
  // The property a flag's name sets, the same for `features.newCheckout` and `features.new-checkout`.
  const properties = (name: string) => projects.flatMap(({ adapter }) => adapter.configKeys?.(name)[0] ?? []);
  const own = new Set(properties(flag));
  const camel = camelKey(flag);
  if (flags.some((f) => f.flag === flag || properties(f.flag).some((p) => own.has(p)))) return undefined;
  if (candidates.some((c) => c.camelCased && c.flag === camel)) return undefined;

  const constants = candidates.filter((c) => c.symbol === flag || c.symbol?.endsWith(`.${flag}`));
  if (constants.length) {
    const suggestions = [...new Set(constants.map((c) => c.flag))];
    return {
      message: `${flag} is the name of a constant, not of a flag: run \`flagrm baseline\` with ${suggestions.join(" or ")}.`,
      suggestions,
    };
  }
  const names = flags.map((f) => f.flag);
  const found = (pattern: RegExp) =>
    projects.some(({ ctx }) => ctx.files.some((file) => pattern.test(ctx.text(file) ?? "")));
  const nowhere = (suggestions: string[]): UnknownFlag => ({
    message:
      `No flag ${flag} was found in any project, so verify has nothing to look for.` +
      (suggestions.length ? ` Did you mean ${suggestions.join(" or ")}?` : ""),
    suggestions,
  });
  // `NewCheckout` for `new-checkout`: the code may hold that name for something else, such as a class.
  const respelled = names.filter((n) => normalizeName(n) === normalizeName(flag));
  if (respelled.length && !found(new RegExp(`(["'\`])${escapeRegExp(flag)}\\1`))) return nowhere(respelled);

  const spellings = [
    flag,
    camel,
    ...keys,
    `${FEATURE_MANAGEMENT_SECTION}__${flag}`,
    `${FEATURE_MANAGEMENT_SECTION}:${flag}`,
  ];
  // `new-checkout-v2` is another flag; an environment variable may have a prefix (`FEATURE_NEW_CHECKOUT`).
  const whole = new RegExp(`(?<![A-Za-z0-9-])(?:${spellings.map(escapeRegExp).join("|")})(?![\\w-])`, "i");
  if (found(whole)) return undefined;
  return nowhere(closestNames(flag, names, Math.max(1, Math.floor(normalizeName(flag).length / 4))));
}
