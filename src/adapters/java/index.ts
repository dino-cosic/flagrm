/** Java in Maven and Gradle projects, Spring included. */

import fs from "node:fs";
import path from "node:path";
import type { Adapter } from "../../core/adapter.js";
import { ADAPTER_DEFAULTS } from "../../core/adapter-defaults.js";
import type { DetectedProject } from "../../core/detect.js";
import { topmost } from "../../core/detect-markers.js";
import { cachedTextReader } from "../../core/file-text.js";
import { SOURCE_IGNORE_GLOBS } from "../../core/scan.js";
import { relativePath } from "../../core/util.js";
import { isAndroidBuild } from "./android.js";
import { discoverJavaFlags } from "./discover.js";
import { javaFlow } from "./flow.js";
import { sectionFlag } from "./spring.js";

/**
 * Sources, Spring configuration and templates. Build output holds copies of
 * them, but a package may be named `build`, so only its own folders are left out.
 */
const JAVA_GLOBS = [
  "**/*.{java,kt,kts}",
  "**/*.{properties,yaml,yml,json,xml,html}",
  "**/.env",
  "**/.env.*",
  "!**/target/**",
  "!**/build/{classes,generated,libs,reports,resources,test-results,tmp}/**",
  "!**/bin/{main,test,default}/**",
  "!**/out/{production,test}/**",
];

const GRADLE_FILES = ["settings.gradle", "settings.gradle.kts", "build.gradle", "build.gradle.kts"];

/**
 * The topmost Gradle builds among `files` that aren't only Android's. A folder
 * with its own settings file is a build of its own, judged without the build
 * around it, and found when that one is left out.
 */
function javaBuilds(cwd: string, files: string[]): string[] {
  const text = cachedTextReader();
  const under = (dir: string) => (file: string) => dir === "." || file.startsWith(`${dir}/`);
  const search = (inside: string[], below: boolean): string[] =>
    topmost(inside).flatMap((marker) => {
      const dir = path.posix.dirname(marker);
      const all = inside.filter(under(dir));
      const others = all
        .filter((file) => path.posix.basename(file).startsWith("settings."))
        .map((file) => path.posix.dirname(file))
        .filter((other) => other !== dir);
      const nested = all.filter((file) => others.some((other) => under(other)(file)));
      const own = all.filter((file) => !nested.includes(file)).map((file) => path.join(cwd, file));
      return isAndroidBuild(path.join(cwd, dir), own, text, below) ? search(nested, true) : [marker];
    });
  return search(files, false);
}

/**
 * The build, test and results of the Maven or Gradle project in `root`, with
 * its wrapper when it has one; none without a build file.
 */
export function javaCommands(
  root: string,
  platform: NodeJS.Platform,
): { build?: string; test?: string; testResults?: string } {
  const has = (file: string) => fs.existsSync(path.join(root, file));
  const windows = platform === "win32";
  const wrapper = (name: string, batch: string, otherwise: string) => {
    const file = windows ? batch : name;
    if (!has(file)) return otherwise;
    return windows ? file : `./${file}`;
  };
  if (has("pom.xml")) {
    const mvn = wrapper("mvnw", "mvnw.cmd", "mvn");
    return {
      build: `${mvn} -B test-compile`,
      // Modules that depend on a failed one are still skipped; ignoring failures would hide them.
      test: `${mvn} -B test --fail-at-end`,
      testResults: path.join(root, "**/target/surefire-reports/TEST-*.xml"),
    };
  }
  if (!GRADLE_FILES.some(has)) return {};
  const gradle = wrapper("gradlew", "gradlew.bat", "gradle");
  return {
    build: `${gradle} testClasses`,
    // Gradle skips up-to-date tests and restores results from its cache: without these, none are written.
    test: `${gradle} --no-build-cache cleanTest test --continue`,
    testResults: path.join(root, "**/build/test-results/test/*.xml"),
  };
}

/** The commented-out commands `init` writes for a Maven or Gradle project. */
function configLines(p: DetectedProject, cwd: string): string[] {
  const root = path.join(cwd, p.path);
  const { build, test, testResults } = javaCommands(root, process.platform);
  return [
    `    # build: ${build}`,
    `    # test: ${test}`,
    ...(testResults ? [`    # testResults: ./${relativePath(cwd, testResults)}`] : []),
    `    # methods: [${ADAPTER_DEFAULTS.java.methods.join(", ")}]`,
    `    # attributes: [${ADAPTER_DEFAULTS.java.attributes.join(", ")}]`,
  ];
}

/**
 * The environment variables Spring binds `features.new-checkout` to, and how the property
 * is written inside a longer string (`@ConditionalOnExpression`, SpEL, XML, test
 * properties). Spring also binds `features.newCheckout`, which counts when it is set.
 * Without a dot, the name alone would match unrelated words.
 */
function springSpellings(flag: string): string[] {
  if (!flag.includes(".")) return [];
  const variables = [flag.replace(/-/g, ""), flag.replace(/-/g, "_")].map((s) => s.replace(/\./g, "_").toUpperCase());
  const camel = flag.replace(/-+([a-z0-9])/g, (_, next: string) => next.toUpperCase());
  return [
    ...new Set(variables),
    `\${${flag}}`,
    `\${${flag}:true}`,
    `\${${flag}:false}`,
    // Once when there is no dash to fold.
    ...new Set([`${flag}=true`, `${flag}=false`, `${camel}=true`, `${camel}=false`]),
  ];
}

export const javaAdapter: Adapter = {
  id: "java",
  searchesJson: true,
  defaultGlobs: JAVA_GLOBS,
  ignoreGlobs: SOURCE_IGNORE_GLOBS,
  // Each topmost `pom.xml`, then the Gradle builds that no Maven project holds and that aren't only Android's.
  detect: ({ cwd, find }) => {
    const maven = topmost(find("**/pom.xml"));
    const inMaven = (file: string) =>
      maven.some((pom) => {
        const dir = path.posix.dirname(pom);
        return dir === "." || file.startsWith(`${dir}/`);
      });
    const gradle = javaBuilds(
      cwd,
      find(`**/{${GRADLE_FILES.join(",")}}`).filter((file) => !inMaven(file)),
    );
    return [...maven, ...gradle].map((marker) => ({ path: path.posix.dirname(marker), marker }));
  },
  configLines,
  resultsHint: (ctx, { root }) => {
    const { testResults } = javaCommands(ctx.root, process.platform);
    const pattern = testResults ? `./${relativePath(root, testResults)}` : "a path or glob of the JUnit XML files";
    return `set testResults: ${pattern}`;
  },
  discover: async (ctx) => discoverJavaFlags(ctx),
  configKeys: springSpellings,
  sectionFlag,
  flow: javaFlow,
  defaultCommands: (ctx) => javaCommands(ctx.root, process.platform),
  unusedDiagnostics: () => ({ skipped: "javac reports no unused code" }),
};
