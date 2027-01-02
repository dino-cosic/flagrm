import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { takeBaseline } from "../src/core/baseline.js";
import { loadConfig } from "../src/core/config.js";
import { stopDecision } from "../src/core/hook.js";
import { buildInventory } from "../src/core/inventory.js";
import { verifyMarkdown } from "../src/core/markdown.js";
import { resolveProjects } from "../src/core/registry.js";
import { verifyFlag } from "../src/core/verify/index.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-json-")));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const write = (rel: string, text: string) => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const FLAG = "py-new";
const SOURCES: Record<string, [string, string]> = {
  go: ["main.go", `package main\n\nfunc f() bool { return c.IsEnabled("${FLAG}") }\n`],
  java: ["src/main/java/A.java", `class A { boolean f() { return c.isEnabled("${FLAG}"); } }\n`],
  python: ["app.py", `def f():\n    return c.is_enabled("${FLAG}")\n`],
  typescript: ["src/a.ts", `export const f = () => c.isEnabled("${FLAG}");\n`],
  angular: ["src/a.ts", `export const f = () => c.isEnabled("${FLAG}");\n`],
  dotnet: ["A.cs", `class A { bool F() => c.IsEnabled("${FLAG}"); }\n`],
  generic: ["main.go", `package main\n\nfunc f() bool { return c.IsEnabled("${FLAG}") }\n`],
};

/** A removal of the only use in source, with `left` still there. */
async function leftovers(adapter: string, left: Record<string, string>, flag = FLAG) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp });
  const globs = adapter === "generic" ? ', globs: ["**/*.{go,json}"]' : "";
  write(
    "flagrm.config.yaml",
    `projects:\n  - { name: a, adapter: ${adapter}, path: ., build: false, test: false${globs} }\n`,
  );
  write(".gitignore", ".flagrm/\n");
  const [file, text] = SOURCES[adapter];
  write(file, text.replaceAll(FLAG, flag));
  for (const rel of Object.keys(left)) write(rel, left[rel]);
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
  const workspace = () => resolveProjects(loadConfig({}, tmp));
  await takeBaseline(tmp, workspace(), flag, { checks: false });
  fs.rmSync(path.join(tmp, file));
  const { report } = await verifyFlag(tmp, workspace(), flag, { skip: ["build", "tests"], reuse: false });
  const check = report.checks.find((c) => c.id === "leftovers");
  return {
    status: check?.status,
    findings: (check?.findings ?? []).map(
      (f) =>
        `${f.severity} ${path
          .relative(tmp, f.file as string)
          .split(path.sep)
          .join("/")} ${f.message}`,
    ),
    workspace,
  };
}

describe.each(["go", "java", "python", "typescript"])("JSON leftovers of a %s project", (adapter) => {
  it.each([
    ["a key", `{"${FLAG}": true}\n`],
    ["a value", `{"flags": ["${FLAG}"]}\n`],
    ["a file with comments", `// flags\r\n{\r\n  /* on */ "${FLAG}": true,\r\n}\r\n`],
    ["a broken file", `{"${FLAG}": tru`],
  ])("fails on %s", async (_name, json) => {
    const { status, findings } = await leftovers(adapter, { "config/flags.json": json });
    expect(findings).toEqual([`fail config/flags.json still references ${FLAG}`]);
    expect(status).toBe("fail");
  });

  it("warns about a comment", async () => {
    const { findings } = await leftovers(adapter, { "flags.json": `{\n  // "${FLAG}": true\n}\n` });
    expect(findings).toEqual([`warn flags.json comment mentions ${FLAG}`]);
  });

  it("passes on longer strings and on files that tools own", async () => {
    const json = `{"${FLAG}": "1"}\n`;
    const { status } = await leftovers(adapter, {
      "data.json": `{"note": "drop ${FLAG} soon", "${FLAG}-v2": true, "url": "http://x/${FLAG}"}\n`,
      "package.json": json,
      "web/package-lock.json": json,
      "tsconfig.base.json": json,
      "jsconfig.json": json,
    });
    expect(status).toBe("pass");
  });

  it("doesn't count JSON in the references of list", async () => {
    const { workspace } = await leftovers(adapter, { "flags.json": `{"${FLAG}": true}\n` });
    write(SOURCES[adapter][0], SOURCES[adapter][1]);
    const report = await buildInventory(workspace());
    expect(report.flags.find((f) => f.flag === FLAG)?.references.total).toBe(1);
  });
});

it.each(["angular", "dotnet", "generic"])("leaves a %s project's JSON unread, as before", async (adapter) => {
  const { status } = await leftovers(adapter, { "flags.json": `{"${FLAG}": true}\n` });
  expect(status).toBe("pass");
});

it("finds another spelling of a Spring property in JSON", async () => {
  const { findings } = await leftovers(
    "java",
    { "task.json": '{"environment": [{"name": "FEATURES_NEWCHECKOUT", "value": "true"}]}\n' },
    "features.new-checkout",
  );
  expect(findings).toEqual(["fail task.json still references FEATURES_NEWCHECKOUT"]);
});

it("reads a large JSON file quickly", async () => {
  const rows = '{"name": "x", "path": "a/b/c"},\n'.repeat(100_000);
  const { findings } = await leftovers("python", { "big.json": `[\n${rows}"${FLAG}"]\n` });
  expect(findings).toEqual([`fail big.json still references ${FLAG}`]);
}, 30_000);

describe("a one-word flag in JSON", () => {
  const TEXTS = { "i18n.json": '{"search": "Search"}\n', "openapi.json": '{"tags": ["search"]}\n' };

  it("warns, in the report, markdown and Stop hook alike, and fails with --strict", async () => {
    const { status, findings } = await leftovers("typescript", TEXTS, "search");
    expect(status).toBe("warn");
    expect(findings.sort()).toEqual([
      "warn i18n.json may still name search",
      "warn openapi.json may still name search",
    ]);

    const workspace = resolveProjects(loadConfig({}, tmp));
    const { report } = await verifyFlag(tmp, workspace, "search", { reuse: false });
    expect(report.checks.find((c) => c.id === "leftovers")?.summary).toBe("2 JSON strings that may name it");
    expect(report.status).not.toBe("fail");
    expect(verifyMarkdown(report, tmp)).toContain("may still name search");
    expect(stopDecision(tmp, {})).toMatchObject({ block: false });

    const strict = await verifyFlag(tmp, workspace, "search", { strict: true, reuse: false });
    expect(strict.report.status).toBe("fail");
    expect(stopDecision(tmp, {})).toMatchObject({ block: true });
  });

  it("fails on a boolean setting, and on a flag of several words anywhere", async () => {
    const one = await leftovers("typescript", { "flags.json": '{"search": false}\n' }, "search");
    expect(one.status).toBe("fail");
    fs.rmSync(path.join(tmp, ".git"), { recursive: true, force: true });
    const several = await leftovers("typescript", TEXTS_OF("new-search"), "new-search");
    expect(several.status).toBe("fail");
  });
});

const TEXTS_OF = (flag: string) => ({ "i18n.json": `{"title": "${flag}"}\n` });
