import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { assertOwnNames, nameReads } from "../src/core/name-owner.js";
import { resolveProjects } from "../src/core/registry.js";

let tmp: string;

const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
  fs.writeFileSync(path.join(tmp, rel), text);
};
const workspace = () => resolveProjects(loadConfig({}, tmp));
const FLAGS = [
  { flag: "Paging", aliases: ["FeatureFlags.Paging"] },
  { flag: "PagingV2", aliases: ["FeatureFlags.PagingV2"] },
];
const reads = (name: string) => nameReads(workspace(), name, undefined, FLAGS).map((r) => r.flags);

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-owner-")));
  write(
    "flagrm.config.yaml",
    "projects:\n  - name: web\n    adapter: angular\n    path: web\n    build: false\n    test: false\n" +
      "  - name: api\n    adapter: dotnet\n    path: api\n    build: false\n    test: false\n",
  );
  write("web/flags.ts", "export enum FeatureFlags {\n  Paging = 'Paging',\n  PagingV2 = 'PagingV2',\n}\n");
  write(
    "web/list.ts",
    [
      "export class List {",
      "  pagedV2Eval = this.flags.isEnabled(FeatureFlags.PagingV2);",
      "  readonly pagedTyped: boolean = this.flags.isEnabled('Paging');",
      "  get pagedGetter(): boolean {",
      "    return this.flags.isEnabled(FeatureFlags.PagingV2);",
      "  }",
      "  pagedArrow = () => this.flags.isEnabled(FeatureFlags.Paging) && this.flags.isEnabled(FeatureFlags.PagingV2);",
      "  // pagedComment = this.flags.isEnabled(FeatureFlags.PagingV2);",
      "  pagedString = 'FeatureFlags.PagingV2 is read elsewhere';",
      "  pagedPassed = this.input;",
      "  show() { return this.cond ? pagedV2Eval : 'Paging'; }",
      "}",
      "",
    ].join("\n"),
  );
  write(
    "api/Paging.cs",
    [
      "public class Paging {",
      '    public bool PagedProp => _features.IsEnabled("PagingV2");',
      '    public bool PagedMethod() { return _features.IsEnabled("Paging"); }',
      "    void M(string s) { switch (s) { case PagedProp: break; } }",
      "}",
      "",
    ].join("\n"),
  );
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("nameReads", () => {
  it("finds the flags read where a name is declared or assigned, in TS and C#", () => {
    expect(reads("pagedV2Eval")).toEqual([["PagingV2"]]);
    expect(reads("pagedTyped")).toEqual([["Paging"]]);
    expect(reads("pagedGetter")).toEqual([["PagingV2"]]);
    expect(reads("pagedArrow")).toEqual([["Paging", "PagingV2"]]);
    expect(reads("PagedProp")).toEqual([["PagingV2"]]);
    expect(reads("PagedMethod")).toEqual([["Paging"]]);
  });

  it("ignores comments, a qualified name inside a string, ternary branches and case labels", () => {
    expect(reads("pagedString")).toEqual([[]]);
    expect(reads("pagedPassed")).toEqual([[]]);
    expect(reads("pagedComment")).toEqual([]);
  });

  it("doesn't take an inequality or a ternary condition for an assignment", () => {
    write(
      "web/guard.ts",
      [
        "export class Guard {",
        "  pagedBanner = false;",
        "  m(pagedOpts) { if (pagedOpts != null && this.flags.isEnabled(FeatureFlags.PagingV2)) {} }",
        "  o = this.pagedBanner ? { e: this.flags.isEnabled(FeatureFlags.PagingV2) } : {};",
        "}",
        "",
      ].join("\n"),
    );
    expect(reads("pagedOpts")).toEqual([]);
    expect(reads("pagedBanner")).toEqual([[]]);
  });

  it("looks only in the given files", () => {
    expect(nameReads(workspace(), "PagedProp", [path.join(tmp, "web/list.ts")], FLAGS)).toEqual([]);
  });
});

describe("assertOwnNames", () => {
  const agent = (name: string) => ({ name, kind: "wrapper" as const, source: "agent" as const });

  it("refuses a name whose code reads only another flag, naming it and where", async () => {
    await expect(assertOwnNames(tmp, workspace(), "Paging", [agent("pagedV2Eval")])).rejects.toThrow(
      '"pagedV2Eval" reads PagingV2, not Paging (web/list.ts:2); not recorded.',
    );
  });

  it("counts a renamed import of the registry as reading this flag", async () => {
    write(
      "web/aliased.ts",
      "import { FeatureFlags as AppFlags } from './flags';\nexport const pagedAliased = AppFlags.Paging && FeatureFlags.PagingV2;\n",
    );
    await expect(assertOwnNames(tmp, workspace(), "Paging", [agent("pagedAliased")])).resolves.toBeUndefined();
  });

  it("accepts a name reading this flag (with others or not), no flag, or a mix of sites", async () => {
    write("web/other.ts", "export const pagedV2Eval = this.flags.isEnabled('Paging');\n");
    await expect(
      assertOwnNames(tmp, workspace(), "Paging", [
        agent("pagedArrow"),
        agent("pagedPassed"),
        agent("pagedV2Eval"),
        agent("nowhere"),
      ]),
    ).resolves.toBeUndefined();
  });
});

describe("Python names", () => {
  const PY = [
    { flag: "new-checkout", aliases: ["Flags.NEW_CHECKOUT"] },
    { flag: "dark-mode", aliases: ["Flags.DARK_MODE"] },
  ];
  const py = (name: string) => nameReads(workspace(), name, undefined, PY).map((r) => r.flags);

  beforeEach(() => {
    write(
      "flagrm.config.yaml",
      "projects:\n  - name: api\n    adapter: generic\n    methods: [is_enabled]\n    path: api\n    build: false\n    test: false\n",
    );
    write(
      "api/features.py",
      [
        "def dark_mode_on(user):",
        '    """Not the "new-checkout" switch."""',
        "",
        "    # nor new-checkout",
        "    half = user.id // 2",
        '    return is_enabled("dark-mode", half)',
        'UNRELATED = is_enabled("new-checkout")',
        "",
        "class Checkout:",
        "    async def express_on(self) -> bool:",
        "        return await is_enabled(Flags.NEW_CHECKOUT)",
        "",
        "    def show(self):",
        "        if dark_mode_on:",
        '            self.theme: str = pick(is_enabled("dark-mode"),',
        "                                  Flags.NEW_CHECKOUT)",
        "        with (promo := is_enabled(Flags.DARK_MODE)):",
        "            return {dark_mode_on: 1}",
        "",
      ].join("\n"),
    );
  });

  it("reads a def up to the next line indented no deeper, and other statements to their end", () => {
    expect(py("dark_mode_on")).toEqual([["dark-mode"]]);
    expect(py("express_on")).toEqual([["new-checkout"]]);
    expect(py("UNRELATED")).toEqual([["new-checkout"]]);
    expect(py("theme")).toEqual([["new-checkout", "dark-mode"]]);
    expect(py("promo")).toEqual([["dark-mode"]]);
  });

  it("doesn't take a keyword argument or a parameter for an assignment", () => {
    write(
      "api/calls.py",
      [
        'run(banner=is_enabled("dark-mode"))',
        "run(",
        '    footer=is_enabled("dark-mode"),',
        ")",
        'def f(header: bool = is_enabled("dark-mode")): pass',
        'if (sidebar := is_enabled("dark-mode")):',
        "    pass",
        "",
      ].join("\n"),
    );
    expect(py("banner")).toEqual([]);
    expect(py("footer")).toEqual([]);
    expect(py("header")).toEqual([]);
    expect(py("sidebar")).toEqual([["dark-mode"]]);
  });

  it("refuses a name that reads only another flag", async () => {
    const agent = { name: "dark_mode_on", kind: "wrapper" as const, source: "agent" as const };
    await expect(assertOwnNames(tmp, workspace(), "new-checkout", [agent])).rejects.toThrow(
      '"dark_mode_on" reads dark-mode, not new-checkout (api/features.py:1); not recorded.',
    );
  });
});
