/**
 * `flagrm list` discovery for TypeScript sources: flag registries
 * (`typescript/registries.ts`) and the boolean flags of Angular
 * `environment*.ts` files.
 *
 * Each file is only parsed, never type-checked, so discovery stays cheap on
 * large workspaces.
 */

import path from "node:path";
import ts from "typescript";
import { configEnvironment } from "../../core/discover.js";
import type { FlagCandidate } from "../../core/types.js";
import { discoverRegistries, propertyName, REGISTRY_NAME, unwrap } from "../typescript/registries.js";

const ENVIRONMENT_FILE = /^environment(?:\..+)?\.ts$/;

/** Candidate flags declared in one TypeScript file. */
export function discoverTypeScript(text: string, file: string, project: string): FlagCandidate[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out = discoverRegistries(sf, file, project);
  const line = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  if (ENVIRONMENT_FILE.test(path.basename(file))) {
    const environment = configEnvironment(file);
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && REGISTRY_NAME.test(propertyName(node.name) ?? "")) {
        const obj = unwrap(node.initializer);
        if (ts.isObjectLiteralExpression(obj)) {
          for (const prop of obj.properties) {
            if (!ts.isPropertyAssignment(prop)) continue;
            const flag = propertyName(prop.name);
            const value = unwrap(prop.initializer).kind;
            if (flag === undefined) continue;
            if (value !== ts.SyntaxKind.TrueKeyword && value !== ts.SyntaxKind.FalseKeyword) continue;
            const state = value === ts.SyntaxKind.TrueKeyword ? "on" : "off";
            out.push({ flag, project, source: "config", file, line: line(prop), environment, state });
          }
          return;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return out;
}
