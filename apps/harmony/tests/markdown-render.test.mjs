// Node 22: node --experimental-strip-types --test tests/markdown-render.test.mjs
// Exercise the parser and the actual text/marker providers, not ArkUI pixels or layout.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const tmp = mkdtempSync(join(tmpdir(), 'clarvy-render-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const source = (name) => readFileSync(new URL(`../entry/src/main/ets/${name}.ets`, import.meta.url), 'utf8');
for (const folder of ['model', 'utils']) mkdirSync(join(tmp, folder));
for (const name of ['model/Models', 'model/MarkdownParser', 'utils/HumanCopy']) {
  writeFileSync(join(tmp, `${name}.mts`), source(name).replace(/from '(\.[^']+)'/g, "from '$1.mts'"));
}
const component = source('components/ChatMessageItem');
const providers = ['getInlineSpans', 'getBlockListLevel', 'getBlockListMarker'].map((method) => {
  const start = component.indexOf(`  private ${method}(`);
  assert.notEqual(start, -1);
  return component.slice(start, component.indexOf('\n  }', start) + 4);
});
writeFileSync(join(tmp, 'Text.mts'), `
import { parseInlineSpans, parseAssistantMarkdown } from './model/MarkdownParser.mts';
export class Text {
  blocks;
  constructor(text) { this.blocks = parseAssistantMarkdown(text).blocks; }
  getBlock(i) { return this.blocks[i]; }
  ${providers.join('\n')}
}`);
const { Text } = await import(pathToFileURL(join(tmp, 'Text.mts')).href);

for (const [raw, expected] of [
  ['预算$10-$20'], ['原价$100，现价$80'], ['会员$9/月，企业$20/月'], ['年费$1,200.50/月费$110.50'],
  ['预算$25，面积$x^2$', '预算$25，面积x²'], ['单价 $50'], ['模板 ${name}/${price}'],
  ['预算$10-$'], ['模板 ${user}，公式$x^2$', '模板 ${user}，公式x²'],
  ['每月$10/月，折扣$x^2$', '每月$10/月，折扣x²'],
  ['代码 `$10-$20`', '代码 $10-$20'], ['公式 $x^2$', '公式 x²'], ['代数 $2x+1$', '代数 2x+1'],
  ['算式 $10-5$', '算式 10-5'], ['结果 $\\frac{1}{2}$', '结果 1/2'],
  ['链接 [价格$10-$20](https://example.org)', '链接 价格$10-$20'],
  ['$$\\frac{1}{\\frac{2}{3}}$$', '1/(2/3)'], ['$$\\frac{1}{x+y}$$', '1/(x+y)'],
]) {
  test(raw, () => {
    const view = new Text(raw);
    const [b] = view.blocks;
    const got = b.type === 'math' ? b.text : view.getInlineSpans(b.text).map((s) => s.text).join('');
    assert.equal(got, expected ?? raw);
  });
}

test('fenced template code', () => {
  const code = 'const s = `${a}/${b}`;';
  const [b] = new Text(`\`\`\`js\n${code}\n\`\`\``).blocks;
  assert.equal(b.type, 'code');
  assert.equal(b.text.trim(), code);
});

test('nested bullets do not advance the ordered sequence, including streaming append', () => {
  const prefix = '3. 甲\n  - 子项\n4. 乙\n\n';
  for (const raw of [prefix, `${prefix}5. 丙\n  - 附注\n6. 丁`]) {
    const view = new Text(raw);
    for (const [i, b] of view.blocks.entries()) {
      assert.deepEqual(b.itemLevels, [0, 1, 0]);
      assert.deepEqual(b.items.map((_, j) => view.getBlockListMarker(i, j)), [`${3 + 2 * i}.`, '◦', `${4 + 2 * i}.`]);
    }
  }
});

test('linear ordered markers including mixed levels', () => {
  for (const nested of [false, true]) {
    const rows = Array.from({ length: 500 }, (_, i) => `${i + 1}. 项目${i}${nested ? '\n  - 子项' : ''}`);
    const view = new Text(rows.join('\n'));
    const [b] = view.blocks;
    let reads = 0;
    b.itemLevels = new Proxy(b.itemLevels, {
      get(target, key) {
        if (/^\d+$/.test(key)) reads++;
        return target[key];
      },
    });
    assert.equal(b.items.length, nested ? 1000 : 500);
    b.items.forEach((_, j) => {
      const expected = nested && j % 2 ? '◦' : `${nested ? j / 2 + 1 : j + 1}.`;
      assert.equal(view.getBlockListMarker(0, j), expected);
    });
    assert.ok(reads <= 2 * b.items.length, `${b.items.length} markers read ${reads} levels`);
  }
});
