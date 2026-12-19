/**
 * Product UI AST entry-marker scanning and capability catalog validation for
 * `scripts/check-v5-tutorials.ts`.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import ts from "typescript";
import {
  PRODUCT_CAPABILITY_LIST,
  type ProductFeatureId,
} from "../../../packages/web-react/src/lib/productCapabilities.ts";
import {
  TUTORIAL_MEDIA,
  TUTORIAL_TOPICS,
  type TutorialMediaKey,
} from "../../../packages/web-react/src/lib/tutorialCatalog.ts";
import {
  FEATURE_BY_KEY,
  FEATURE_IDS,
  type Marker,
  ROOT,
  SRC_ROOT,
  fail,
  stable,
} from "./shared.ts";

const printer = ts.createPrinter({
  removeComments: true,
  newLine: ts.NewLineKind.LineFeed,
});

function semanticNode(node: ts.Node, sourceFile: ts.SourceFile): string {
  return printer
    .printNode(ts.EmitHint.Unspecified, node, sourceFile)
    .replace(/\s+/g, " ")
    .trim();
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      // 教程本身与离线媒体舞台不能反过来充当“真实产品入口”。
      if (path === join(SRC_ROOT, "components/tutorial")) continue;
      out.push(...sourceFiles(path));
    } else if (
      (extname(name) === ".tsx" || extname(name) === ".ts") &&
      name !== "tutorialCapture.tsx" &&
      !name.endsWith(".test.ts") &&
      !name.endsWith(".test.tsx") &&
      !name.endsWith(".spec.ts") &&
      !name.endsWith(".spec.tsx")
    ) {
      out.push(path);
    }
  }
  return out.sort();
}

function jsxName(node: ts.JsxTagNameExpression): string {
  return node.getText();
}

function jsxAttribute(
  node: ts.JsxOpeningLikeElement,
  name: string,
): ts.JsxAttribute | undefined {
  return node.attributes.properties.find(
    (property): property is ts.JsxAttribute =>
      ts.isJsxAttribute(property) && property.name.getText() === name,
  );
}

function featureIdFromExpression(
  expression: ts.Expression | undefined,
): ProductFeatureId | null {
  if (!expression) return null;
  if (ts.isStringLiteralLike(expression)) {
    return FEATURE_IDS.has(expression.text)
      ? (expression.text as ProductFeatureId)
      : null;
  }
  if (
    ts.isPropertyAccessExpression(expression) &&
    expression.name.text === "id" &&
    ts.isPropertyAccessExpression(expression.expression) &&
    ts.isIdentifier(expression.expression.expression) &&
    expression.expression.expression.text === "PRODUCT_CAPABILITIES"
  ) {
    return FEATURE_BY_KEY.get(expression.expression.name.text) ?? null;
  }
  return null;
}

function featureIdFromAttribute(
  attribute: ts.JsxAttribute,
): ProductFeatureId | null {
  if (!attribute.initializer) return null;
  if (ts.isStringLiteral(attribute.initializer)) {
    return featureIdFromExpression(attribute.initializer);
  }
  if (ts.isJsxExpression(attribute.initializer)) {
    return featureIdFromExpression(attribute.initializer.expression);
  }
  return null;
}

function markerSlice(opening: ts.JsxOpeningLikeElement): ts.Node {
  return ts.isJsxOpeningElement(opening) && ts.isJsxElement(opening.parent)
    ? opening.parent
    : opening;
}

const NATIVE_INTERACTIVE_TAGS = new Set([
  "button",
  "input",
  "select",
  "textarea",
  "summary",
]);

/** 设计系统里可被用户点选、且历史上可绕过入口登记的组件。 */
export const INTERACTIVE_COMPONENT_NAMES = new Set([
  "Button",
  "IconButton",
  "Switch",
  "DropdownMenuItem",
  "DropdownMenuSubTrigger",
]);

export function isInteractiveJsxName(name: string): boolean {
  return (
    NATIVE_INTERACTIVE_TAGS.has(name) || INTERACTIVE_COMPONENT_NAMES.has(name)
  );
}

function isInteractive(opening: ts.JsxOpeningLikeElement): boolean {
  const name = jsxName(opening.tagName);
  if (name === "a")
    return !!jsxAttribute(opening, "href") || !!jsxAttribute(opening, "role");
  return isInteractiveJsxName(name);
}

function isConditionallyWrapped(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current && !ts.isSourceFile(current)) {
    if (ts.isConditionalExpression(current)) return true;
    if (
      ts.isBinaryExpression(current) &&
      (current.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        current.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

export function entryIdentityKey(file: string, node: ts.Node): string {
  let tag = "unknown";
  let asChild = false;
  if (ts.isJsxElement(node)) {
    tag = jsxName(node.openingElement.tagName);
    asChild = !!jsxAttribute(node.openingElement, "asChild");
  } else if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
    tag = jsxName(node.tagName);
    asChild = !!jsxAttribute(node, "asChild");
  } else if (ts.isObjectLiteralExpression(node)) {
    tag = "object-featureId";
  }
  return [
    file,
    tag,
    asChild ? "asChild" : "own",
    isConditionallyWrapped(node) ? "conditional" : "always",
  ].join("|");
}

function validateScope(
  scope: ts.JsxOpeningLikeElement,
  sourceFile: ts.SourceFile,
  errors: string[],
): void {
  const root = markerSlice(scope);
  const visit = (node: ts.Node): void => {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      node !== scope
    ) {
      if (isInteractive(node)) {
        const feature = jsxAttribute(node, "data-product-feature");
        const control = jsxAttribute(node, "data-product-control");
        if (!feature && !control) {
          const pos = sourceFile.getLineAndCharacterOfPosition(
            node.getStart(sourceFile),
          );
          errors.push(
            `${relative(ROOT, sourceFile.fileName)}:${pos.line + 1} <${jsxName(node.tagName)}> 位于 data-product-entry-scope 内，但没有 data-product-feature 或 data-product-control`,
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
}

export function collectMarkers(): Marker[] {
  const markers: Marker[] = [];
  const errors: string[] = [];
  const scopes = new Set<string>();

  for (const file of sourceFiles(SRC_ROOT)) {
    const sourceText = readFileSync(file, "utf8");
    const sourceFile = ts.createSourceFile(
      file,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      extname(file) === ".tsx" ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );

    const addMarker = (id: ProductFeatureId, node: ts.Node): void => {
      const pos = sourceFile.getLineAndCharacterOfPosition(
        node.getStart(sourceFile),
      );
      // 与上方 HISTORY_REPO_PATH 同款归一化：标记路径进 sourceHash / entryIdentityHash，
      // Windows 的反斜杠会让 26 个能力全部报「功能源 / 入口身份变化」（tutorials 审计 TU-37）。
      const rel = relative(ROOT, file).replaceAll("\\", "/");
      markers.push({
        id,
        file: rel,
        line: pos.line + 1,
        semantic: semanticNode(node, sourceFile),
        identity: entryIdentityKey(rel, node),
      });
    };

    const visit = (node: ts.Node): void => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const featureAttribute = jsxAttribute(node, "data-product-feature");
        if (featureAttribute) {
          const id = featureIdFromAttribute(featureAttribute);
          if (!id) {
            const pos = sourceFile.getLineAndCharacterOfPosition(
              node.getStart(sourceFile),
            );
            // Tabs 的 `it.featureId` 是渲染器；真实 id 由各 items 对象字面量登记。
            if (
              !["{it.featureId}", "{featureId}"].includes(
                featureAttribute.initializer?.getText() ?? "",
              )
            ) {
              errors.push(
                `${relative(ROOT, file)}:${pos.line + 1} data-product-feature 必须引用 PRODUCT_CAPABILITIES.<key>.id 或稳定 id 字面量`,
              );
            }
          } else {
            addMarker(id, markerSlice(node));
          }
        }

        const featureProp = jsxAttribute(node, "featureId");
        if (featureProp) {
          const id = featureIdFromAttribute(featureProp);
          if (id) addMarker(id, markerSlice(node));
        }

        const scopeAttribute = jsxAttribute(node, "data-product-entry-scope");
        if (scopeAttribute) {
          const value =
            scopeAttribute.initializer?.getText().replace(/^['"]|['"]$/g, "") ??
            "";
          if (!value)
            errors.push(
              `${relative(ROOT, file)}: data-product-entry-scope 必须有稳定名称`,
            );
          else if (scopes.has(value))
            errors.push(`data-product-entry-scope 重名：${value}`);
          else scopes.add(value);
          validateScope(node, sourceFile, errors);
        }
      }

      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText() === "featureId"
      ) {
        const id = featureIdFromExpression(node.initializer);
        if (id)
          addMarker(
            id,
            ts.isObjectLiteralExpression(node.parent) ? node.parent : node,
          );
        else if (!node.initializer.getText().includes(".featureId")) {
          const pos = sourceFile.getLineAndCharacterOfPosition(
            node.getStart(sourceFile),
          );
          errors.push(
            `${relative(ROOT, file)}:${pos.line + 1} featureId 必须引用 PRODUCT_CAPABILITIES.<key>.id`,
          );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  if (errors.length) fail(`教程入口覆盖检查失败：\n- ${errors.join("\n- ")}`);
  return markers;
}

export function validateCatalog(markers: Marker[]): void {
  const registryIds = [...FEATURE_IDS].sort();
  const topicIds = Object.keys(TUTORIAL_TOPICS).sort();
  if (stable(registryIds) !== stable(topicIds)) {
    fail(
      `能力注册表与教程目录不一一对应：registry=${registryIds.join(",")} topics=${topicIds.join(",")}`,
    );
  }

  const targetIds = new Set(markers.map((marker) => marker.id));
  const missingTargets = registryIds.filter(
    (id) => !targetIds.has(id as ProductFeatureId),
  );
  if (missingTargets.length) {
    fail(
      `以下能力没有真实 UI 目标标记 data-product-feature/featureId：${missingTargets.join(", ")}`,
    );
  }

  for (const feature of PRODUCT_CAPABILITY_LIST) {
    const id = feature.id as ProductFeatureId;
    const topic = TUTORIAL_TOPICS[id];
    if (topic.featureId !== id) fail(`${id}: topic.featureId 不一致`);
    if (!Number.isInteger(topic.contentVersion) || topic.contentVersion < 1) {
      fail(`${id}: contentVersion 必须是正整数`);
    }
    if (topic.intro.length < 70 || topic.outcome.length < 20)
      fail(`${id}: 介绍或学习结果过短`);
    if (
      topic.scenarios.length < 3 ||
      topic.steps.length < 4 ||
      topic.tips.length < 2
    ) {
      fail(`${id}: 教程至少需要 3 个场景、4 个步骤、2 条建议`);
    }
    if (topic.cautions.length < 1) fail(`${id}: 至少需要 1 条风险/注意事项`);
    const related = new Set(topic.related);
    if (related.size !== topic.related.length || related.has(id))
      fail(`${id}: related 必须唯一且不能指向自身`);
    for (const relatedId of related)
      if (!FEATURE_IDS.has(relatedId)) fail(`${id}: 未知相关教程 ${relatedId}`);
    if (!(topic.media in TUTORIAL_MEDIA))
      fail(`${id}: 未知媒体 ${topic.media}`);
    if (
      feature.destination.kind === "focus" &&
      !FEATURE_IDS.has(feature.destination.target)
    ) {
      fail(`${id}: focus 目标 ${feature.destination.target} 未登记`);
    }
  }
  const usedMedia = new Set(
    Object.values(TUTORIAL_TOPICS).map((topic) => topic.media),
  );
  const mediaIds = Object.keys(TUTORIAL_MEDIA).sort();
  if (stable(mediaIds) !== stable(registryIds)) {
    fail(
      `媒体目录必须与 ${FEATURE_IDS.size} 个能力稳定 ID 一一对应：media=${mediaIds.join(",")}`,
    );
  }
  for (const id of registryIds as ProductFeatureId[]) {
    const topic = TUTORIAL_TOPICS[id];
    const media = TUTORIAL_MEDIA[id];
    if (topic.media !== id)
      fail(`${id}: 禁止复用其他章节媒体，topic.media 必须等于 feature id`);
    if (
      media.poster !== `/tutorials/${id}.webp` ||
      media.video !== `/tutorials/${id}.webm`
    ) {
      fail(`${id}: 媒体文件名必须直接使用稳定 feature id`);
    }
  }
  const unusedMedia = Object.keys(TUTORIAL_MEDIA).filter(
    (key) => !usedMedia.has(key as TutorialMediaKey),
  );
  if (unusedMedia.length)
    fail(`存在未被任何教程引用的媒体：${unusedMedia.join(", ")}`);
}
