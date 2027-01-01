// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Spring placeholders, not templates
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverJavaFlags } from "../src/adapters/java/discover.js";
import { discoverSpring } from "../src/adapters/java/spring.js";
import { takeBaseline } from "../src/core/baseline.js";
import { loadConfig } from "../src/core/config.js";
import { discoverCandidates } from "../src/core/inventory.js";
import { findIdentifiers } from "../src/core/mentions.js";
import { getAdapter, resolveProjects } from "../src/core/registry.js";
import { verifyFlag } from "../src/core/verify/index.js";
import { projectContext } from "./support/projects.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-java-discover-")));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const write = (rel: string, text: string) => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const spring = (name: string, ...lines: string[]) =>
  discoverSpring(lines.join("\n"), path.join(tmp, name), "api", ["ConditionalOnProperty"]);
const flags = (name: string, ...lines: string[]) => spring(name, ...lines).map((c) => c.flag);
const configured = (name: string, ...lines: string[]) =>
  spring(name, ...lines).map((c) => [c.flag, c.state, c.environment, c.line]);

const discover = async () => {
  const ctx = projectContext("java", tmp, { methods: ["isEnabled"], attributes: ["ConditionalOnProperty"] });
  return discoverJavaFlags(ctx);
};

describe("enum flags", () => {
  it("takes the members of an enum named like a flag, feature or toggle", async () => {
    write(
      "Features.java",
      [
        "enum Features {",
        "  // NOT_ME,",
        "  NEW_CHECKOUT,",
        '  @Deprecated(since = "1,0") DARK_MODE("dark, mode"),',
        "  EXPRESS { boolean on() { return true; } };",
        "",
        "  private static final int MAX = 3;",
        "  Features() {}",
        "  Features(String key) {}",
        "  boolean isActive() { return false; }",
        "}",
        "enum ToggleKind { A, B, }",
        "enum Color { RED }",
      ].join("\n"),
    );
    const found = (await discover()).filter((c) => c.symbolKind === "enum-member");
    expect(found.map((c) => [c.flag, c.symbol, c.line, c.source])).toEqual([
      ["NEW_CHECKOUT", "Features.NEW_CHECKOUT", 3, "constant"],
      ["DARK_MODE", "Features.DARK_MODE", 4, "constant"],
      ["EXPRESS", "Features.EXPRESS", 5, "constant"],
      ["A", "ToggleKind.A", 12, "constant"],
      ["B", "ToggleKind.B", 12, "constant"],
    ]);
  });
});

describe("enum flags with a key", () => {
  const enumFlags = async (...constants: string[]) => {
    write("Feature.java", `enum Feature {\n  ${constants.join(",\n  ")};\n  Feature(String... s) {}\n}\n`);
    return (await discover()).filter((c) => c.symbolKind === "enum-member").map((c) => [c.flag, c.symbol]);
  };

  it.each([
    ['NEW_CHECKOUT("new-checkout")', "new-checkout"],
    ['NEW_CHECKOUT("features.new-checkout")', "features.new-checkout"],
    ['NEW_CHECKOUT(/* "old" */ "nc_v2", true)', "nc_v2"],
    ['NEW_CHECKOUT("new-checkout", "Turns the new checkout on")', "new-checkout"],
    ['NEW_CHECKOUT("payments", "new-checkout")', "new-checkout"],
    ['NEW_CHECKOUT("features.newCheckout", "team.payments")', "features.newCheckout"],
    // No string that is clearly the key.
    ['NEW_CHECKOUT("payments", "web")', "NEW_CHECKOUT"],
    ['NEW_CHECKOUT("Turns it on, for now")', "NEW_CHECKOUT"],
    ['NEW_CHECKOUT(Keys.of("new-checkout"))', "NEW_CHECKOUT"],
    ['NEW_CHECKOUT("new-" + SUFFIX)', "NEW_CHECKOUT"],
    ["NEW_CHECKOUT(true)", "NEW_CHECKOUT"],
    ['@Deprecated(since = "1.0") NEW_CHECKOUT', "NEW_CHECKOUT"],
    ['NEW_CHECKOUT { String key() { return "x"; } }', "NEW_CHECKOUT"],
  ])("reads %s as %s", async (constant, flag) => {
    expect(await enumFlags(constant)).toEqual([[flag, "Feature.NEW_CHECKOUT"]]);
  });

  it("keeps the constants' names when they share a string", async () => {
    expect(await enumFlags('SEARCH("web")', 'CART("web")', 'PAY("pay-v2")')).toEqual([
      ["SEARCH", "Feature.SEARCH"],
      ["CART", "Feature.CART"],
      ["pay-v2", "Feature.PAY"],
    ]);
  });
});

describe("leftovers of an enum flag", () => {
  const FLAG = "new-checkout";
  const ENUM = `enum Feature {\n  NEW_CHECKOUT("${FLAG}");\n  Feature(String key) {}\n}\n`;

  async function leftovers(left: Record<string, string>) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp });
    write("flagrm.config.yaml", "projects:\n  - { name: api, adapter: java, path: ., build: false, test: false }\n");
    write(".gitignore", ".flagrm/\n");
    write("src/main/java/Feature.java", ENUM);
    for (const rel of Object.keys(left)) write(rel, left[rel]);
    git("init", "-q");
    git("add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
    const workspace = () => resolveProjects(loadConfig({}, tmp));
    await takeBaseline(tmp, workspace(), FLAG, { checks: false });
    write("src/main/java/Feature.java", "enum Feature {\n  ;\n}\n");
    const { report } = await verifyFlag(tmp, workspace(), FLAG, { skip: ["build", "tests"], reuse: false });
    const check = report.checks.find((c) => c.id === "leftovers");
    return (check?.findings ?? []).map((f) => `${f.severity} ${path.basename(f.file as string)} ${f.message}`);
  }

  it.each([
    ["application.yml", "features:\n  new-checkout: true\n"],
    ["application.properties", "features.new-checkout=true\n"],
    ["application.yml", "features:\n  newCheckout: true\n"],
    ["application.yml", "features: {new-checkout: true}\n"],
    ["application.properties", "app.toggles.newCheckout=false\n"],
  ])("fails on a setting left under a section in %s: %j", async (name, text) => {
    expect(await leftovers({ [`src/main/resources/${name}`]: text })).toEqual([
      expect.stringMatching(new RegExp(`^fail ${name.replace(".", "\\.")} still `)),
    ]);
  });

  it.each([
    ["another flag's setting", { "src/main/resources/application.yml": "features:\n  new-checkout-v2: true\n" }],
    ["a deeper setting", { "src/main/resources/application.yml": "features:\n  billing:\n    newCheckout: true\n" }],
    [
      "a property that is a flag of its own",
      {
        "src/main/resources/application.yml": "features:\n  newCheckout: true\n",
        "src/main/java/B.java": 'class B { boolean on(Client c) { return c.isEnabled("features.newCheckout"); } }\n',
      },
    ],
    [
      "a flag spelled like it",
      {
        "src/main/resources/application.yml": "features:\n  newCheckout: true\n",
        "src/main/java/B.java": 'class B { boolean on(Client c) { return c.isEnabled("newCheckout"); } }\n',
      },
    ],
  ])("passes on %s", async (_name, left) => {
    expect(await leftovers(left)).toEqual([]);
  });
});

describe("@ConditionalOnProperty", () => {
  it.each([
    ['@ConditionalOnProperty("a.b")', ["a.b"]],
    ['@ConditionalOnProperty(name = "a.b")', ["a.b"]],
    ['@ConditionalOnProperty(value = "a.b", havingValue = "false")', ["a.b"]],
    ['@ConditionalOnProperty(prefix = "a", name = "b", matchIfMissing = true)', ["a.b"]],
    ['@ConditionalOnProperty(name = "b", prefix = "a.")', ["a.b"]],
    ['@ConditionalOnProperty(name = {"a.b", "a.c"})', ["a.b", "a.c"]],
    ['@ConditionalOnProperty(prefix = "a", value = {"b", "c"})', ["a.b", "a.c"]],
    ['@org.springframework.boot.autoconfigure.condition.ConditionalOnProperty("a.b")', ["a.b"]],
    ['// @ConditionalOnProperty("a.b")', []],
    ['String s = "@ConditionalOnProperty(\\"a.b\\")";', []],
    ["@ConditionalOnProperty(name = KEY)", []],
    ['@ConditionalOnProperty(prefix = PREFIX, name = "b")', []],
  ])("reads %s", (annotation, expected) => {
    const found = spring("A.java", annotation, "class A {}");
    expect(found.map((c) => c.flag)).toEqual(expected);
    for (const c of found) expect(c.source).toBe("attribute");
  });

  it("reads a configured attribute of one's own the same way", () => {
    const text = '@FeatureGate("a.b") class A {}';
    expect(discoverSpring(text, "A.java", "api", ["FeatureGate"]).map((c) => c.flag)).toEqual(["a.b"]);
  });
});

describe("@Value", () => {
  it.each([
    ['@Value("${features.new-checkout:false}") private String a;', ["features.new-checkout"]],
    ['@Value("${features.new-checkout:on}") String a;', ["features.new-checkout"]],
    ['@Value(value = "${features.new-checkout}") private boolean a;', ["features.new-checkout"]],
    ['A(@Value("${features.new-checkout}") final Boolean a) {}', ["features.new-checkout"]],
    ['@Value("${features.new-checkout}") @Nullable private volatile Boolean a;', ["features.new-checkout"]],
    ['@Value("${app.title:Shop}") private String title;', []],
    ['@Value("${app.title}") private String title;', []],
    ['@Value("${app.size:3}") private int size;', []],
    ['@Value("app ${a.b:true}") private String a;', []],
  ])("reads %s", (declaration, expected) => {
    expect(flags("A.java", "class A {", declaration, "}")).toEqual(expected);
  });
});

describe("Spring configuration files", () => {
  it("flattens nested YAML, with the profile as environment", () => {
    expect(
      configured(
        "application-prod.yml",
        "features:",
        "  new-checkout: true",
        "  checkout:",
        "    express: off",
        "app:",
        "  title: true",
        "my:",
        "  feature-flags:",
        "    a: ${A:false}",
      ),
    ).toEqual([
      ["features.new-checkout", "on", "prod", 2],
      ["features.checkout.express", "off", "prod", 4],
      ["my.feature-flags.a", "unknown", "prod", 9],
    ]);
  });

  it.each(["feature", "Features", "featureflags", "feature-flag", "toggle", "toggles"])(
    "takes a section named %s",
    (section) => {
      expect(flags("application.yaml", `${section}:`, "  a: true")).toEqual([`${section}.a`]);
    },
  );

  it("counts quoted booleans, a placeholder without a default and dotted keys, and nothing else", () => {
    expect(
      configured(
        "bootstrap.yml",
        'features.a: "off"',
        "features:",
        "  b: ${B}",
        "  c: ${C:Shop}",
        "  d: 3",
        "  e: hello",
        "  f:",
        "  g: [true]",
      ),
    ).toEqual([
      ["features.a", "off", "default", 1],
      ["features.b", "unknown", "default", 3],
    ]);
  });

  it("reads every document of a file, and merge keys", () => {
    expect(
      flags("application.yml", "defaults: &d", "  a: true", "features:", "  <<: *d", "---", "features:", "  b: on"),
    ).toEqual(["features.a", "features.b"]);
  });

  it("reads properties files", () => {
    expect(
      configured(
        "application-dev.properties",
        "# features.commented=true",
        "! features.bang=true",
        "features.a=true",
        "  features.b : OFF",
        "features.c ${C:true}",
        "features.title=Shop",
        "app.d=true",
      ),
    ).toEqual([
      ["features.a", "on", "dev", 3],
      ["features.b", "off", "dev", 4],
      ["features.c", "unknown", "dev", 5],
    ]);
  });

  it("reads no other files", () => {
    expect(flags("config.yml", "features:", "  a: true")).toEqual([]);
    expect(flags("application.json", '{"features": {"a": true}}')).toEqual([]);
  });

  it.each([
    ["an unquoted Maven placeholder", ["info:", "  version: @project.version@", "features:", "  new-checkout: true"]],
    ["a tab for indentation", ["features:", "\tnew-checkout: true"]],
    ["an unclosed quote above", ['app: "x', "features:", "  new-checkout: true"]],
    ["a second colon above", ["a: b: c", "features:", "  new-checkout: true"]],
    ["template lines around", ["{{- if .x }}", "features:", "  new-checkout: true", "{{- end }}"]],
  ])("still finds the flags of a file with %s", (_name, lines) => {
    expect(flags("application.yml", ...lines)).toContain("features.new-checkout");
  });

  it("lists a flag of a broken file once", () => {
    expect(flags("application.yml", "v: @project.version@", "features:", "  a: true")).toEqual(["features.a"]);
  });

  // Each level doubles what the aliases stand for: walked in full, this never ends.
  it("stops expanding aliases, and still reads the file's flags", () => {
    const levels = Array.from({ length: 21 }, (_, i) => `a${i + 1}: &a${i + 1} {p: *a${i}, q: *a${i}}`);
    const started = performance.now();
    const found = flags("application.yml", "a0: &a0 {x: 1}", ...levels, "features:", "  new-checkout: true");
    expect(found).toEqual(["features.new-checkout"]);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  // Past either limit the lines are read, and a flow map on one of them still counts.
  const many = Array.from({ length: 12_000 }, (_, i) => `k${i}: 1`);
  const long = Array.from({ length: 2_000 }, () => `# ${"x".repeat(1_000)}`);
  it.each([
    ["more settings than are walked", many],
    ["more characters than are parsed", long],
  ])("reads a one-line flow map in a file with %s", (_name, before) => {
    const found = configured(
      "application.yml",
      ...before,
      `features: {new-checkout: true, "dark-mode": 'off', title: Shop, port: \${PORT:1}}`,
      "my: {toggles: {a: on}, b: true} # {features: {c: true}}",
    );
    expect(found.map(([flag, state]) => [flag, state])).toEqual([
      ["features.new-checkout", "on"],
      ["features.dark-mode", "off"],
      ["my.toggles.a", "on"],
    ]);
  });

  it("parses a file of a few hundred kilobytes whole", () => {
    const comments = Array.from({ length: 300 }, () => `# ${"x".repeat(1_000)}`);
    expect(flags("application.yml", ...comments, "features: {", "  new-checkout: true }")).toEqual([
      "features.new-checkout",
    ]);
  });

  // More than a function call takes as arguments.
  it("takes any number of flags from one file", async () => {
    const lines = Array.from({ length: 200_000 }, (_, i) => `  k${i}: true`);
    write("application.yml", ["features:", ...lines].join("\n"));
    write("Features.java", `enum Features { ${Array.from({ length: 200_000 }, (_, i) => `K${i}`).join(", ")} }`);
    expect((await discover()).length).toBe(400_000);
    const ctx = projectContext("java", tmp, { methods: ["isEnabled"] });
    expect((await discoverCandidates([{ adapter: getAdapter("java"), ctx }])).length).toBe(400_000);
  });

  it("doesn't fail on a file it can't read at all", async () => {
    write("application.yml", "\u0000\u0001: [}{ *nope &x *x <<: *x\n");
    write("other/application.yml", "a: &a [*a]\nfeatures:\n  x: *missing\n");
    write("Features.java", "enum Features { A }");
    expect((await discover()).map((c) => c.flag)).toContain("A");
  });
});

describe("configKeys", () => {
  const keys = (flag: string) => getAdapter("java").configKeys?.(flag);

  it("gives the environment variable spellings of a dotted flag, then those inside a longer string", () => {
    const inString = (flag: string) => [
      `\${${flag}}`,
      `\${${flag}:true}`,
      `\${${flag}:false}`,
      `${flag}=true`,
      `${flag}=false`,
    ];
    expect(keys("features.new-checkout")).toEqual([
      "FEATURES_NEWCHECKOUT",
      "FEATURES_NEW_CHECKOUT",
      ...inString("features.new-checkout"),
      "features.newCheckout=true",
      "features.newCheckout=false",
    ]);
    expect(keys("features.express")).toEqual(["FEATURES_EXPRESS", ...inString("features.express")]);
  });

  it("gives none for a flag without a dot", () => {
    expect(keys("new-checkout")).toEqual([]);
  });
});

describe("leftovers", () => {
  const FLAG = "features.new-checkout";
  const USE = ["class A {", `  boolean on(Client c) { return c.isEnabled("${FLAG}"); }`, "}", ""].join("\n");

  interface Use {
    adapter: string;
    file: string;
    before: string;
    after: string;
  }
  const JAVA: Use = { adapter: "java", file: "src/main/java/A.java", before: USE, after: "class A {}\n" };

  /** A removal of the only use, with `left` as what stays besides it. */
  async function leftovers(left: Record<string, string>, use = JAVA) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp });
    const project = `{ name: api, adapter: ${use.adapter}, path: ., build: false, test: false }`;
    write("flagrm.config.yaml", `projects:\n  - ${project}\n`);
    write(".gitignore", ".flagrm/\n");
    write(use.file, use.before);
    for (const rel of Object.keys(left)) write(rel, left[rel]);
    git("init", "-q");
    git("add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
    const workspace = () => resolveProjects(loadConfig({}, tmp));
    await takeBaseline(tmp, workspace(), FLAG, { checks: false });
    write(use.file, use.after);
    const { report } = await verifyFlag(tmp, workspace(), FLAG, { skip: ["build", "tests"], reuse: false });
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
    };
  }

  it.each([
    "billing.features.new-checkout=true",
    "billing-features.new-checkout=false",
    "billing.features.newCheckout=true",
    "java -Dbilling.features.new-checkout=true -jar app.jar",
    "run --billing.features.new-checkout=true",
    'x = "billing.features.new-checkout=true"',
  ])("passes on another flag's longer key in %j", async (line) => {
    const result = await leftovers({ "compose.yml": `command: ${line}\n` });
    expect(result).toEqual({ status: "pass", findings: [] });
  });

  it("passes on another flag's longer key in a properties file", async () => {
    const result = await leftovers({
      "src/main/resources/application.properties": "billing.features.new-checkout=true\n",
    });
    expect(result).toEqual({ status: "pass", findings: [] });
  });

  it.each([
    "java -Dfeatures.new-checkout=true -jar app.jar",
    'JAVA_OPTS="-Dfeatures.new-checkout=true"',
    "java -Dfeatures.newCheckout=false -jar app.jar",
    "java -jar app.jar --features.new-checkout=true",
    "features.new-checkout=true",
  ])("fails on this flag in %j", async (line) => {
    const result = await leftovers({ "compose.yml": `command: ${line}\n` });
    expect(result.findings).toEqual([expect.stringMatching(/^fail compose\.yml still references /)]);
  });

  it("fails on one profile's entry", async () => {
    const result = await leftovers({
      "src/main/resources/application-prod.yml": "features:\n  new-checkout: true\n",
      "src/main/resources/application.yml": "features:\n  dark-mode: true\n",
    });
    expect(result).toEqual({
      status: "fail",
      findings: [`fail src/main/resources/application-prod.yml still configured ${FLAG}`],
    });
  });

  it.each([
    ["src/main/resources/application.properties", `${FLAG}=true\n`],
    ["src/main/resources/application.yml", "features:\n  new-checkout: ${NEW_CHECKOUT:false}\n"],
    ["src/main/resources/application.yml", "features:\n  new-checkout: on\n"],
    ["src/main/resources/application.yml", "features:\n  new-checkout: ${NEW_CHECKOUT}\n"],
    ["src/main/resources/application-it.yml", "v: @project.version@\nfeatures:\n  new-checkout: true\n"],
    [".env", "FEATURES_NEWCHECKOUT=true\n"],
    [".env.production", "export FEATURES_NEW_CHECKOUT=false\n"],
    ["docker-compose.yml", "services:\n  api:\n    environment:\n      - FEATURES_NEWCHECKOUT=true\n"],
    ["docker-compose.yaml", 'services:\n  api:\n    environment:\n      FEATURES_NEW_CHECKOUT: "true"\n'],
    ["k8s/deploy.yaml", '        env:\n        - name: "features_newcheckout"\n          value: "true"\n'],
  ])("fails on %s", async (file, text) => {
    const result = await leftovers({ [file]: text });
    expect(result.status).toBe("fail");
    expect(result.findings.join("\n")).toContain(file);
  });

  // The flag inside a longer string, or under Spring's other spelling of the same property.
  it.each([
    ["src/main/java/B.java", `@ConditionalOnExpression("\${${FLAG}:false}") class B {}\n`],
    ["src/main/java/B.java", `@ConditionalOnExpression("\${${FLAG}}") class B {}\n`],
    ["src/main/java/B.java", `class B { @Value("#{\${${FLAG}:true} ? 1 : 2}") int n; }\n`],
    ["src/main/kotlin/B.kt", `class B { @Value("\\\${${FLAG}}") lateinit var on: String }\n`],
    ["src/main/resources/logback.xml", `<c><if condition="\${${FLAG}}"/></c>\n`],
    ["src/test/java/BTest.java", `@SpringBootTest(properties = "${FLAG}=true") class BTest {}\n`],
    ["src/test/java/BTest.java", `class BTest { void a() { runner.withPropertyValues("${FLAG}=false"); } }\n`],
    ["src/main/resources/application.yml", "features:\n  newCheckout: true\n"],
    ["src/main/resources/application-prod.properties", "features.newCheckout=false\n"],
    ["src/main/java/B.java", '@ConditionalOnBooleanProperty(prefix = "features", name = "new-checkout") class B {}\n'],
    ["src/main/java/B.java", '@ConditionalOnBooleanProperty("features.new-checkout") class B {}\n'],
  ])("fails on %s with %s", async (file, text) => {
    const result = await leftovers({ [file]: text });
    expect(result.status).toBe("fail");
    expect(result.findings.join("\n")).toContain(file);
  });

  // Spring binds `newCheckout` and `new-checkout` alike, in code and in test properties too.
  it.each([
    ["src/main/java/B.java", '@ConditionalOnProperty("features.newCheckout") class B {}\n'],
    ["src/main/java/B.java", '@ConditionalOnBooleanProperty(prefix = "features", name = "newCheckout") class B {}\n'],
    ["src/main/java/B.java", 'class B { boolean on(Client c) { return c.isEnabled("features.newCheckout"); } }\n'],
    ["src/test/java/BTest.java", '@TestPropertySource(properties = "features.newCheckout=true") class BTest {}\n'],
    ["src/test/java/BTest.java", '@SpringBootTest(properties = "features.newCheckout=false") class BTest {}\n'],
  ])("fails on the other spelling in %s: %s", async (file, text) => {
    const result = await leftovers({ [file]: text });
    expect(result.status).toBe("fail");
    expect(result.findings.join("\n")).toContain(file);
  });

  it("leaves a flag that differs by more than spelling alone, in code and test properties", async () => {
    const result = await leftovers({
      "src/main/java/B.java": [
        '@ConditionalOnProperty("features.newCheckoutV2") class B {',
        '  boolean on(Client c) { return c.isEnabled("features.newCheckoutV2"); }',
        '  String bare = "features.newCheckout";',
        "}",
        "",
      ].join("\n"),
      "src/test/java/BTest.java": '@TestPropertySource(properties = "features.newCheckoutV2=true") class BTest {}\n',
    });
    expect(result.findings).toEqual([]);
  });

  // The match is the Java adapter's, through configKeys: elsewhere the two spellings stay two flags.
  it.each([
    {
      adapter: "dotnet",
      file: "A.cs",
      before: `class A { bool On() => flags.IsEnabled("${FLAG}"); }\n`,
      after: "class A {}\n",
      left: ["B.cs", '[FeatureGate("features.newCheckout")] class B {}\n'],
    },
    {
      adapter: "generic",
      file: "a.ts",
      before: `export const on = () => flags.isEnabled("${FLAG}");\n`,
      after: "export {};\n",
      left: ["b.ts", 'export const on = () => flags.isEnabled("features.newCheckout");\n'],
    },
  ])("doesn't match the other spelling in a $adapter project", async ({ left: [name, text], ...use }) => {
    expect((await leftovers({ [name]: text }, use)).findings).toEqual([]);
    // The other spelling was discovered, so only the adapter's say kept it out.
    const ctx = projectContext(use.adapter as "dotnet" | "generic", tmp, {
      methods: ["IsEnabled", "isEnabled"],
      attributes: ["FeatureGate"],
    });
    const found = await getAdapter(ctx.project.adapter).discover(ctx);
    expect(found.map((c) => c.flag)).toContain("features.newCheckout");
  });

  it("warns about a placeholder in a comment", async () => {
    const result = await leftovers({ "src/main/java/B.java": `// was \${${FLAG}}\nclass B {}\n` });
    expect(result.status).toBe("warn");
  });

  it("leaves a longer flag's placeholders and other spellings alone", async () => {
    const result = await leftovers({
      "src/main/java/B.java": [
        `@ConditionalOnExpression("\${${FLAG}-v2:false}") class B {`,
        `  String a = "\${${FLAG}-v2}";`,
        `  String b = "${FLAG}-v2=true";`,
        '  @ConditionalOnBooleanProperty(prefix = "features", name = "new-checkout-v2") void c() {}',
        "}",
        "",
      ].join("\n"),
      "src/main/resources/application.yml": "features:\n  newCheckoutV2: true\n  darkMode: true\n",
    });
    expect(result.findings).toEqual([]);
  });

  // Both give FEATURES_NEW_CHECKOUT, and Spring still binds them apart: only the spelling
  // without dashes says which property a name is.
  it.each([
    ["src/main/resources/application.yml", "features:\n  new:\n    checkout: true\n"],
    ["src/main/resources/application.properties", "features.new.checkout=true\n"],
    ["src/main/java/B.java", '@ConditionalOnProperty("features.new.checkout") class B {}\n'],
    ["src/main/java/B.java", 'class B { boolean on(Client c) { return c.isEnabled("features.new_checkout"); } }\n'],
  ])("takes the property in %s for another one: %s", async (file, text) => {
    expect((await leftovers({ [file]: text })).findings).toEqual([]);
  });

  it("leaves another flag's configuration alone", async () => {
    const result = await leftovers({
      ".env": "FEATURES_NEWCHECKOUTV2=true\nFEATURES_DARKMODE=true\n",
      "src/main/resources/application.yml": "features:\n  new-checkout-v2: true\n",
    });
    expect(result.findings).toEqual([]);
  });
});

describe("the constant's name of a keyed flag", () => {
  const FEATURE = "src/main/java/Feature.java";
  const USE = "src/main/java/A.java";
  const enumOf = (name: string, key: string) =>
    `enum ${name} {\n  NEW_CHECKOUT("${key}");\n  ${name}(String key) {}\n}\n`;

  /** A repository with the enum, a use of its constant and its setting. */
  function repository(extra: Record<string, string> = {}) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp });
    write("flagrm.config.yaml", "projects:\n  - { name: api, adapter: java, path: ., build: false, test: false }\n");
    write(".gitignore", ".flagrm/\n");
    write(FEATURE, enumOf("Feature", "new-checkout"));
    write(USE, "class A {\n  boolean on() { return Feature.NEW_CHECKOUT.isActive(); }\n}\n");
    write("src/main/resources/application.yml", "features:\n  new-checkout: true\n");
    for (const rel of Object.keys(extra)) write(rel, extra[rel]);
    git("init", "-q");
    git("add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
    return () => resolveProjects(loadConfig({}, tmp));
  }

  const remove = () => {
    write(FEATURE, "enum Feature {\n  ;\n}\n");
    write(USE, "class A {}\n");
  };

  const leftovers = async (workspace: ReturnType<typeof repository>, flag = "NEW_CHECKOUT") => {
    const { report } = await verifyFlag(tmp, workspace(), flag, { skip: ["build", "tests"], reuse: false });
    const check = report.checks.find((c) => c.id === "leftovers");
    return (check?.findings ?? []).map((f) => `${f.severity} ${path.basename(f.file as string)} ${f.message}`);
  };

  it("records the constant and the key, and checks both", async () => {
    const workspace = repository();
    const { baseline } = await takeBaseline(tmp, workspace(), "NEW_CHECKOUT", { checks: false });
    expect(baseline.key).toBe("new-checkout");
    expect(baseline.names.map((n) => `${n.kind} ${n.name}`)).toEqual(
      expect.arrayContaining(["literal NEW_CHECKOUT", "literal new-checkout", "alias Feature.NEW_CHECKOUT"]),
    );
    const before = await leftovers(workspace);
    for (const file of ["Feature.java", "A.java", "application.yml"]) {
      expect(before.some((f) => f.startsWith(`fail ${file} `))).toBe(true);
    }
    remove();
    expect(await leftovers(workspace)).toEqual(["fail application.yml still references new-checkout"]);
    write("src/main/resources/application.yml", "features:\n  newCheckout: true\n");
    expect(await leftovers(workspace)).toEqual(["fail application.yml still configured features.newCheckout"]);
    write("src/main/resources/application.yml", "features: {}\n");
    expect(await leftovers(workspace)).toEqual([]);
  });

  it("still fails on the constant with a baseline that 1.5.0 wrote", async () => {
    const workspace = repository();
    const { baseline, file } = await takeBaseline(tmp, workspace(), "NEW_CHECKOUT", { checks: false });
    const { key: _key, ...old } = baseline;
    const names = baseline.names.filter((n) => n.name !== "new-checkout");
    fs.writeFileSync(file, JSON.stringify({ ...old, names }));
    write(USE, "class A {}\n");
    // While the constant is there its key is known, so the setting fails too, which 1.5.0 let pass.
    expect(await leftovers(workspace)).toEqual([
      "fail Feature.java still defined Feature.NEW_CHECKOUT",
      "fail application.yml still configured features.new-checkout",
    ]);
  });

  it("takes --name for a name the constant's value goes through, during the removal too", async () => {
    const workspace = repository({
      "src/main/java/B.java":
        'class B {\n  boolean checkoutGate(Client c) { return c.isEnabled("new-checkout"); }\n}\n',
    });
    await takeBaseline(tmp, workspace(), "NEW_CHECKOUT", { checks: false });
    const added = await takeBaseline(tmp, workspace(), "NEW_CHECKOUT", { names: ["checkoutGate"], kind: "wrapper" });
    expect(added.baseline.key).toBe("new-checkout");
    remove();
    const more = await takeBaseline(tmp, workspace(), "NEW_CHECKOUT", { names: ["checkoutGate"], kind: "wrapper" });
    expect(more.baseline.names.some((n) => n.name === "checkoutGate")).toBe(true);
  });

  it("refuses a name that two enums give to different flags, and names both", async () => {
    const workspace = repository({ "src/main/java/Toggle.java": enumOf("Toggle", "checkout-v2") });
    await expect(takeBaseline(tmp, workspace(), "NEW_CHECKOUT", { checks: false })).rejects.toThrow(
      /new-checkout.*checkout-v2|checkout-v2.*new-checkout/,
    );
  });
});

describe("a one-word key", () => {
  const ENUM = "src/main/java/Feature.java";

  async function verify(files: Record<string, string>, exclude: string[] = []) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp });
    const project = "projects:\n  - { name: api, adapter: java, path: ., build: false, test: false }\n";
    write("flagrm.config.yaml", project);
    write(".gitignore", ".flagrm/\n");
    write(ENUM, 'enum Feature {\n  DARK("dark");\n  Feature(String key) {}\n}\n');
    for (const rel of Object.keys(files)) write(rel, files[rel]);
    git("init", "-q");
    git("add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
    const workspace = () => resolveProjects(loadConfig({}, tmp));
    await takeBaseline(tmp, workspace(), "dark", { checks: false });
    write(ENUM, "enum Feature {\n  ;\n}\n");
    if (exclude.length) write("flagrm.config.yaml", `${project}exclude: ${JSON.stringify(exclude)}\n`);
    const { report } = await verifyFlag(tmp, workspace(), "dark", { skip: ["build", "tests"], reuse: false });
    const check = report.checks.find((c) => c.id === "leftovers");
    const named = (severity: string) =>
      (check?.findings ?? []).flatMap((f) => (f.severity === severity && f.file ? [path.basename(f.file)] : []));
    return { status: check?.status, fails: named("fail").sort(), warns: named("warn").sort() };
  }

  const UNRELATED = {
    "themes.json": '{"theme": "dark"}\n',
    "src/main/resources/application.yml": "ui:\n  dark: '#000'\n",
    "docs.yml": "theme: dark\nnote: a dark theme\n",
  };

  it("warns about unrelated JSON and fails on unrelated YAML keys of that word", async () => {
    const result = await verify(UNRELATED);
    expect(result).toEqual({ status: "fail", fails: ["application.yml"], warns: ["themes.json"] });
  });

  it("passes once `exclude` names the unrelated files", async () => {
    const result = await verify(UNRELATED, ["themes.json", "src/main/resources/application.yml"]);
    expect(result).toEqual({ status: "warn", fails: [], warns: [] });
  });

  it("fails on a JSON key of that word set to true or false", async () => {
    const result = await verify({
      "a.json": '{"dark": true}\n',
      "b.json": '{\n  "dark" /* off */: false\n}\n',
      "c.json": '{"dark": {"en": "Dark"}}\n',
      "d.json": '{"tags": ["dark"]}\n',
      "e.json": '{"dark": tru',
    });
    expect(result).toEqual({ status: "fail", fails: ["a.json", "b.json"], warns: ["c.json", "d.json", "e.json"] });
  });
});

describe("an enum constant's string that can't be a key", () => {
  it.each(["true", "OFF", "yes", "none", "Default", "enabled", "PROJ-123"])("keeps the name over %s", async (value) => {
    write("src/main/java/Feature.java", `enum Feature {\n  NEW_CHECKOUT("${value}");\n  Feature(String s) {}\n}\n`);
    expect((await discover()).map((c) => c.flag)).toEqual(["NEW_CHECKOUT"]);
  });

  it("takes the key beside such a value, and a single key without a word of the name", async () => {
    write(
      "src/main/java/Feature.java",
      'enum Feature {\n  NEW_CHECKOUT("nc-v2", "PROJ-1"),\n  SEARCH("true", "find-v2");\n  Feature(String a, String b) {}\n}\n',
    );
    expect((await discover()).map((c) => c.flag).sort()).toEqual(["find-v2", "nc-v2"]);
  });
});

describe("the text before a dotted property name", () => {
  const FLAG = "features.new-checkout";
  const LEFT = [
    "%dev.features.new-checkout=true",
    "%dev,test.features.new-checkout=true",
    '"%dev".features.new-checkout: true',
    '"%dev.features.new-checkout": true',
    "%prod.features.newCheckout=true",
    "systemProp.features.new-checkout=true",
    "env.features.new-checkout=true",
    "value: {{ .Values.features.newCheckout }}",
    "run: helm upgrade x --set app.features.new-checkout=true",
    "run: helm upgrade x --set a=1,app.features.new-checkout=true",
    "run: helm upgrade x --set a=1,b.c=2,app.features.new-checkout=true",
    "run: helm upgrade x --set apps[0].features.new-checkout=true",
    "run: helm upgrade x --set-json app.features.new-checkout=true",
    "run: helm upgrade x --set-literal app.features.new-checkout=true",
    "args: -features.new-checkout=true",
  ];
  const OTHER = [
    "billing.features.new-checkout=true",
    "sub-features.new-checkout=true",
    "a[0].features.new-checkout=true",
    "my.env.features.new-checkout=true",
    "billing.%x.y.features.new-checkout=true",
    "run: helm upgrade x --set a=1 -f b,billing.features.new-checkout=true",
  ];

  const hits = (line: string) => {
    write("src/main/resources/application.properties", `${line}\n`);
    return findIdentifiers([projectContext("java", tmp)], [FLAG, "features.newCheckout"], [], {
      properties: new Set([FLAG, "features.newCheckout"]),
    });
  };

  it.each(LEFT)("is the same property: %s", (line) => {
    expect(hits(line)).toHaveLength(1);
  });

  it.each(OTHER)("is another's: %s", (line) => {
    expect(hits(line)).toEqual([]);
  });

  it.each(["%dev.", "%dev,test."])("fails verify on a setting left under %s", async (profile) => {
    const setting = `${profile}${FLAG}=true\n`;
    write("src/main/resources/application.properties", `${FLAG}=false\n${setting}`);
    write("src/main/java/A.java", `class A { @ConfigProperty(name = "${FLAG}") boolean on; }\n`);
    write("flagrm.config.yaml", "projects:\n  - { name: api, adapter: java, path: ., build: false, test: false }\n");
    const workspace = resolveProjects(loadConfig({}, tmp));
    await takeBaseline(tmp, workspace, FLAG, { checks: false });
    write("src/main/java/A.java", "class A {}\n");
    write("src/main/resources/application.properties", setting);
    const { report } = await verifyFlag(tmp, resolveProjects(loadConfig({}, tmp)), FLAG, {
      skip: ["build", "tests"],
      reuse: false,
    });
    expect(report.checks.find((c) => c.id === "leftovers")?.status).toBe("fail");
  });
});
