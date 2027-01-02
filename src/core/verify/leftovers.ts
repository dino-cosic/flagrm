/**
 * The `leftovers` check: no recorded name of the flag (`baseline.names`) is
 * left anywhere in the projects. Code and config fail; comments warn.
 */

import type { ProjectContext } from "../adapter.js";
import { FEATURE_MANAGEMENT_SECTION } from "../discover.js";
import { camelKey } from "../flag-words.js";
import { discoverCandidates } from "../inventory.js";
import { findIdentifiers, findMentions } from "../mentions.js";
import type { CheckFinding, CheckResult, FlagCandidate, FlagCandidateSource } from "../types.js";
import { relativePath } from "../util.js";
import { checkResult, configFindings, plural, type VerifyContext } from "./context.js";
import { deletedTextFindings } from "./deleted-text.js";

const STILL: Record<FlagCandidateSource, string> = {
  config: "still configured",
  attribute: "still gated by attribute",
  eval: "still evaluated",
  constant: "still defined",
  "object-key": "still defined",
};

/** No separator and no inner capital: `search`, not `new-checkout`, `newCheckout` or `NEW_CHECKOUT`. */
const ONE_WORD = /^[A-Za-z][a-z0-9]*$/;

export async function leftoversCheck(v: VerifyContext): Promise<CheckResult> {
  const byKind = (kind: string) => v.baseline.names.filter((n) => n.kind === kind).map((n) => n.name);
  const literals = byKind("literal");
  const flag = v.baseline.key ?? v.flag;
  const contexts = v.projects.map((p) => p.ctx);
  const readsJson = new Set(v.projects.filter((p) => p.adapter.searchesJson).map((p) => p.ctx));
  const json = (ctx: ProjectContext) => readsJson.has(ctx);
  const findings: CheckFinding[] = [];
  const seen = new Set<string>();
  const add = (f: CheckFinding) => {
    const key = `${f.file}:${f.line}:${f.severity}`;
    if (seen.has(key)) return false;
    seen.add(key);
    findings.push(f);
    return true;
  };

  let possible = 0;
  for (const m of findMentions(contexts, literals, byKind("alias"), { comments: true, json })) {
    // A flag that is one plain word (`search`) is also a word of translations, API files and test data.
    const unsure = !m.inComment && m.mayBeOther && ONE_WORD.test(m.token);
    const verb = m.inComment ? "comment mentions" : unsure ? "may still name" : "still references";
    const added = add({
      severity: m.inComment || unsure ? "warn" : "fail",
      project: m.project,
      file: m.file,
      line: m.line,
      message: `${verb} ${m.token}`,
    });
    if (added && unsure) possible++;
  }
  // The other spellings of the flag the projects' adapters know. A dotted one is a whole property name,
  // as is a dotted flag that has such spellings (`features.new-checkout`).
  const spellings = literals.map((name) => ({
    name,
    keys: v.projects.flatMap(({ adapter }) => adapter.configKeys?.(name) ?? []),
  }));
  const wholeNames = new Set(
    spellings
      .flatMap(({ name, keys }) => (keys.length ? [name, ...keys] : []))
      .filter((entry) => entry.includes(".") && !entry.startsWith("$")),
  );
  const hits = findIdentifiers(
    contexts,
    [...byKind("wrapper"), ...literals],
    // `FeatureManagement__Flag=true` configures the flag through an environment variable (.env, docker-compose);
    // `GetValue<bool>("FeatureManagement:Flag")` reads it by its section-qualified key.
    spellings.flatMap(({ name, keys }) => [
      `${FEATURE_MANAGEMENT_SECTION}__${name}`,
      `${FEATURE_MANAGEMENT_SECTION}:${name}`,
      ...keys,
    ]),
    { json, properties: wholeNames },
  );
  // A local, parameter or field the flag's value travelled through is only checked in its own file.
  const scopes = new Map<string, Set<string> | "everywhere">();
  for (const n of v.baseline.names.filter((x) => x.kind === "wrapper")) {
    const current = scopes.get(n.name);
    if (!n.file || current === "everywhere") scopes.set(n.name, "everywhere");
    else scopes.set(n.name, new Set([...(current ?? []), n.file]));
  }
  for (const hit of hits) {
    const isLiteral = literals.includes(hit.token);
    const scope = isLiteral ? "everywhere" : scopes.get(hit.token);
    if (scope instanceof Set && !scope.has(relativePath(v.root, hit.file))) continue;
    // A bare literal name in code is an identifier that merely shares the name; only its comments and
    // config keys (`new-checkout: true`) count.
    if (isLiteral && !hit.inComment && !hit.isConfigKey) continue;
    add({
      severity: hit.inComment ? "warn" : "fail",
      project: hit.project,
      file: hit.file,
      line: hit.line,
      message: `${hit.inComment ? "comment mentions" : "still references"} ${hit.token}`,
    });
  }
  // Discovery only: the inventory's reference counts would scan every file again for every flag.
  const candidates = await discoverCandidates(v.projects);
  // A flag object read (`flags.newCheckout`) is all that is left of a flag once its literals are gone:
  // it is this flag's when spelled like it, unless it could be another flag's too.
  const key = camelKey(flag);
  // Asked for by its constant's name, the flag is both that name and its key.
  const own = (c: FlagCandidate) => c.flag === v.flag || c.flag === flag || c.constantName === v.flag;
  const shared = candidates.some((c) => !c.camelCased && !own(c) && camelKey(c.flag) === key);
  // A setting, annotation or call under another spelling of the same property (`newCheckout` for
  // `new-checkout`), where the project's adapter says both bind alike.
  const properties = new Map(
    v.projects.map(({ adapter, ctx }) => [ctx.name, { adapter, own: adapter.configKeys?.(flag)[0] }]),
  );
  const sameProperty = (c: FlagCandidate) => {
    const { adapter, own } = properties.get(c.project) ?? {};
    const bound = c.source === "config" || c.source === "attribute" || c.source === "eval";
    return bound && own !== undefined && adapter?.configKeys?.(c.flag)[0] === own;
  };
  // A setting under a flags section, where the flag's own name has none (an enum's `new-checkout` set as
  // `features.newCheckout`). Code that reads the whole key by name makes it a flag of its own.
  const readByName = new Set(candidates.filter((c) => c.source !== "config").map((c) => c.flag));
  const underSection = (c: FlagCandidate) => {
    if (c.source !== "config" || shared || flag.includes(".") || readByName.has(c.flag)) return false;
    const name = properties.get(c.project)?.adapter.sectionFlag?.(c.flag);
    return name !== undefined && camelKey(name) === key;
  };
  for (const c of candidates) {
    if (!own(c) && !underSection(c) && !sameProperty(c) && !(c.camelCased && c.flag === key && !shared)) continue;
    const message = c.camelCased ? `still reads ${key} from a flag object` : `${STILL[c.source]} ${c.symbol ?? c.flag}`;
    add({ severity: "fail", project: c.project, file: c.file, line: c.line, message });
  }

  // Nothing is left of a name that was never there. Names the agent recorded show what was removed.
  const { unknownFlag, names } = v.baseline;
  const unknown = unknownFlag && !names.some((n) => n.source === "agent") ? unknownFlag : undefined;

  const fails = findings.filter((f) => f.severity === "fail").length;
  const warns = findings.length - fails;
  const summary =
    findings.length === 0
      ? "no recorded name left in code or config"
      : [
          fails && `${plural(fails, "reference")} left`,
          warns > possible && `${plural(warns - possible, "comment")} naming the flag`,
          possible && `${plural(possible, "JSON string")} that may name it`,
        ]
          .filter(Boolean)
          .join(", ");
  const offTests = deletedTextFindings(v);
  const offCount = offTests.filter((f) => f.severity === "warn").length;
  const withOff = offCount ? `${summary}; ${plural(offCount, "warning")} about tests of deleted text` : summary;
  const notFound: CheckFinding[] = unknown
    ? [{ severity: "warn", message: `At the baseline: ${unknown.message}` }]
    : [];
  return checkResult("leftovers", unknown && !findings.length ? "the flag was not found at the baseline" : withOff, [
    ...notFound,
    ...findings,
    ...offTests,
    ...configFindings(v, "leftovers"),
  ]);
}
