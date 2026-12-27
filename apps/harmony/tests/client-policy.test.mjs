// Node 20/22: npx tsx --test apps/harmony/tests/client-policy.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const source = name => readFileSync(new URL(`../entry/src/main/ets/${name}.ets`, import.meta.url), 'utf8');
const api = source('net/ClarvyApiClient');
const view = source('components/WorkbenchView');
const chat = source('components/ChatMessageItem');
function member(text, signature, indent = '  ') {
  const start = text.indexOf(signature);
  assert.notEqual(start, -1, signature);
  const end = text.indexOf(`\n${indent}}`, start);
  return text.slice(start, end + indent.length + 2);
}
const code = [
  source('utils/ExternalLink'),
  member(api, 'function parseErrorBody(', ''),
  member(api, 'function isTerminalRefreshError(', ''),
  'export const dialogs = []; export const opened = [];',
  'const promptAction = { showDialog: async opts => { dialogs.push(opts); return {index: 1}; }, showToast() {} };',
  'const triggerLightTap = () => {};',
  'export class TestView { colors = {}; api = { getBaseUrl: () => "https://app.test" };',
  'openExternalInSystemBrowser(url) { opened.push(url); } openExternalUrl(url) { opened.push(url); }',
  'isSameOriginUrl() { return false; } showToastSafe() {}',
  ...['extractScheme', 'isDangerousScheme', 'isHttpOrHttps', 'isSafeSameOriginBlob',
    'handleLoadIntercept', 'confirmAndOpenExternalUrl'].map(name => member(view, `private ${name}(`)),
  member(chat, 'private handleInlineLinkClick('),
  '}',
  'export class Client {',
  member(api, 'private async doRefreshToken('),
  '}',
  'const http = { RequestMethod: { POST: "POST" } }; const delayMs = async () => {};',
].join('\n');
const tmp = mkdtempSync(join(tmpdir(), 'clarvy-client-policy-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const fixture = join(tmp, 'ClientPolicy.mts');
writeFileSync(fixture, code);
const { TestView, dialogs, opened, Client } = await import(pathToFileURL(fixture).href);

test('only embedded about documents pass the navigation interceptor', () => {
  const ui = new TestView();
  const intercept = url => ui.handleLoadIntercept({ data: {
    getRequestUrl: () => url, isMainFrame: () => true, isRequestGesture: () => true,
  } });
  for (const url of ['about:blank', 'about:srcdoc', 'about:srcdoc#section']) assert.equal(intercept(url), false);
  for (const url of ['about:srcdocx', 'about:config', 'javascript:x', 'file:///a', 'intent:x']) assert.equal(intercept(url), true);
  assert.equal(opened.length, 0);
  assert.equal(dialogs.length, 0);
  for (const url of ['mailto:a@example.org', 'tel:123']) assert.equal(intercept(url), true);
  assert.equal(dialogs.length, 2);
});

test('chat and workbench open https directly and show actual http host before opening', () => {
  const ui = new TestView();
  for (const method of ['handleInlineLinkClick', 'confirmAndOpenExternalUrl']) {
    dialogs.length = opened.length = 0;
    ui[method]('https://app.test.example/path');
    assert.deepEqual(opened, ['https://app.test.example/path']);
    assert.equal(dialogs.length, 0);
    ui[method]('http://user@target.example/path?secret=1');
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].message, /target\.example/);
    assert.doesNotMatch(dialogs[0].message, /secret|user/);
  }
});

test('refresh preserves transient/non-JSON 401s and only clears terminal errors', async () => {
  for (const body of ['<html>401</html>', '', '{}', '{"error":"INVALID_REFRESH"}',
    '{"error":{"code":"REFRESH_RACE"}}', '{"error":{"code":"TEMPORARY"}}',
    ...['INVALID_REFRESH', 'TOKEN_REVOKED', 'ACCOUNT_DISABLED', 'VALIDATION'].map(code => JSON.stringify({ error: { code } }))]) {
    let cleared = false;
    const client = new Client();
    client.store = { getAccessToken: () => 'a', getRefreshToken: () => 'r', clearAuth: () => { cleared = true; } };
    client.getBaseUrl = () => 'https://app.test';
    client.authExpiredHandler = null;
    client.executeRaw = async () => ({ statusCode: body.includes('VALIDATION') ? 400 : 401, body });
    await client.doRefreshToken('a');
    assert.equal(cleared, /"code":"(INVALID_REFRESH|TOKEN_REVOKED|ACCOUNT_DISABLED|VALIDATION)"/.test(body), body);
  }
});
