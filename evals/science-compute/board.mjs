// node evals/science-compute/board.mjs OUT [web-react/dist/assets]
// UI contract only: controlled in-memory HTTP fixtures, no engine or credentials.
// Actual engine/queue verification lives in the separate Docker and PG tests.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../../scripts/lib/resolve-browser.mjs';
import { bundle } from './board-browser.mjs';

const out = resolve(process.argv[2] || 'science-ui-results');
const files = await bundle(process.argv[3]);
const origin = 'https://offline-science.invalid';
const api = '/api/science-compute/jobs';
const id = '12345678-1234-4567-8123-123456789012';
const childId = '22345678-1234-4567-8123-123456789012';
const source = ['```openui','root = Col([v])',
  'v = ScienceBoard("计算结果","linked",[],[],[],"","","","","' + id + '")','```'].join('\n');
const script = [
  'import json, math',
  'gain = json.load(open("params.json"))["gain"]',
  'with open("result.csv", "w") as f:',
  '    print("x,y", file=f)',
  '    for i in range(128):',
  '        print(i, gain * math.sin(math.pi*i/16), sep=",", file=f)',
].join('\n');

function sample(gain) {
  const values = Array.from({length:128}, (_,i) => [i, gain * Math.sin(Math.PI*i/16)]);
  return 'x,y\n'+values.join('\n')+'\n';
}
function fixture() {
  const createdAt = '2026-01-08T00:00:00Z';
  const original = {
    id, status:'completed', progress:100, createdAt, startedAt:createdAt,finishedAt:createdAt,
    parentId:null, cancelRequested:false, error:null, position:null, resultCsv:sample(1),
    spec:{ title:'正弦信号 · 合成样本',engine:'python',script,params:{gain:1} },
  };
  const calls = [];
  let edited;
  const messages = [];
  function respond(method,path,request) {
    calls.push(method+' '+path);
    if (path === api && method === 'GET') return { jobs:(edited?[edited, original]:[original])
      .map(j=>({...j,resultCsv:null,spec:{...j.spec,script:''}})) };
    if (path === api && method === 'POST') {
      const body = request.postDataJSON();
      messages.push(body);
      edited = { ...original, spec:body.spec, parentId:body.parentId, id:childId, position:2, progress:0,
        status:'queued', resultCsv:null, startedAt:null, finishedAt:null };
      return { job:edited };
    }
    if (method === 'GET' && path === api+'/'+id) return { job:original };
    if (edited && method === 'GET' && path === api+'/'+childId) return { job:edited };
    if (edited && method === 'POST' && path === api+'/'+childId+'/cancel') {
      edited = { ...edited, status:'cancelled', cancelRequested:true, position:null, finishedAt:createdAt };
      return { job:edited };
    }
    throw new Error('Unexpected endpoint: '+method+' '+path);
  }
  return { respond, calls, messages, running() {
    edited = { ...edited, status:'running', startedAt:createdAt, position:null, progress:33 };
  }, finish() {
    edited = { ...edited, status:'completed', startedAt:createdAt, finishedAt:createdAt,
      position:null, progress:100, resultCsv:sample(2) };
  } };
}

async function run(browser,width) {
  const touch = width < 500;
  const context = await browser.newContext({viewport:{width,height:940},hasTouch:touch, serviceWorkers:'block'});
  const queue = fixture(), errors = [];
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    try {
      if (url.origin === origin) {
        if (req.method()==='GET' && files.has(path)) return route.fulfill(files.get(path));
        if (req.method()==='GET' && path==='/api/board/projects') return route.fulfill({json:{items:[]}});
        if (path.startsWith(api)) return route.fulfill({json:queue.respond(req.method(),path,req)});
      }
      throw new Error('Unexpected browser request: '+path);
    } catch (e) { errors.push(e.message);return route.abort(); }
  });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m=> { if(m.type()==='error') errors.push(m.text().slice(0,350)); });
  page.setDefaultTimeout(12000);
  const card = page.locator('[data-science-board]');
  const plot = card.locator('svg[data-board-main]');
  const button = (name,scope = card) => scope.getByRole('button',{name,exact:true});
  const click = locator => touch ? locator.tap() : locator.click();
  const row = key => card.locator('[data-job-id="'+key+'"]');
  const refresh = () => click(button('刷新任务'));
  const render = flag => page.evaluate(([s,v])=>window.renderBoard(s,v),[source,flag]);
  const snap = async tag => {
    assert.ok(await card.evaluate(el=>el.scrollWidth <= el.clientWidth + 1),'horizontal overflow: '+tag);
    const before = page.viewportSize(), h = Math.ceil((await card.boundingBox()).height);
    try {
      if (h+120>before.height) await page.setViewportSize({width,height:h+120});
      await card.screenshot({path:join(out,width+'-'+tag+'.png')});
    } finally { await page.setViewportSize(before); }
  };
  try {
    await page.goto(origin);
    await page.waitForFunction(()=>typeof window.renderBoard==='function');
    const code = source.split('\n').slice(1,3).join('\n');
    const phase = await page.evaluate(s=>window.compileBoard(s),code);
    assert.equal(phase,'ready','local compiler should accept the 10th positional argument');
    await render(false);
    await page.getByText('请在自己的登录会话里查看私有计算任务。').or(page.locator('[data-openui-fallback]')).first().waitFor();
    assert.equal(await page.locator('[data-openui-fallback]').count(),0);
    assert.equal(await card.count(),0);
    await render(true);
    const open = button('计算池 · 查看任务结果');
    await open.waitFor();
    assert.equal(await plot.count(),0);
    assert.equal(await card.getAttribute('data-count'),'0');
    assert.deepEqual(queue.calls,[]);
    await click(open);
    await row(id).waitFor();
    assert.deepEqual(queue.calls,['GET '+api+'/'+id]);
    assert.equal(await plot.count(),0);
    assert.equal(await button('提交计算').count(),0);
    await snap('receipt');
    await click(button('载入结果',row(id)));
    await plot.waitFor();
    assert.equal(await card.getAttribute('data-count'),'128');
    assert.match(await card.locator('[data-source]').innerText(),/gain=1/);
    assert.ok(await plot.locator('path').count());
    await snap('loaded');
    await click(button('计算池'));
    await click(button('调参重算',row(id)));
    const gain = card.getByLabel('参数 gain',{exact:true});
    await gain.fill('2');
    assert.equal(await card.getByLabel('计算脚本').inputValue(),script);
    assert.equal(queue.messages.length,0);
    await snap('edit');
    await click(button('提交重算'));
    await row(childId).getByText('队列第 2 位').waitFor();
    assert.equal(queue.messages.length,1);
    const submitted = queue.messages[0];
    assert.equal(submitted.spec.params.gain,2);
    assert.equal(submitted.spec.script,script);
    assert.equal(submitted.spec.inputCsv,undefined);
    assert.equal(submitted.parentId,id);
    assert.equal(submitted.sessionKey,'science-local');
    assert.match(submitted.requestId,/^[a-f\d-]{36}$/);
    queue.running();
    await refresh();
    await row(childId).getByText('计算中 · 33%').waitFor();
    if (touch) {
      await click(button('取消任务',row(childId)));
      await row(childId).getByText('已取消').waitFor();
      assert.equal(queue.calls.filter(x=>x==='POST '+api+'/'+childId+'/cancel').length,1);
      assert.match(await card.locator('[data-source]').innerText(),/gain=1/);
      await snap('cancel');
    } else {
      queue.finish();
      await refresh();
      await click(button('载入结果',row(childId)));
      await card.locator('[data-source]').filter({hasText:'gain=2'}).waitFor();
      await click(button('版本记录'));
      await click(button('对照读数'));
      const comparison = await card.innerText();
      assert.match(comparison,/当前 · .*至 2/);
      assert.match(comparison,/记录 · .*至 1/);
      await snap('compare');
      await click(button('恢复版本'));
      await card.locator('[data-source]').filter({hasText:'gain=1'}).waitFor();
    }
    assert.deepEqual(errors,[]);
    return { width,touch,rows:128,result:touch?'cancelled':'compared-and-restored',
      requests:queue.calls,errors,offlineHttpFixture:true };
  } catch(e) {
    console.error('Offline UI replay',width,errors,(await page.locator('body').innerText()).slice(0,650),queue.calls);
    await page.screenshot({path:join(out,width+'-error.png')}).catch(()=>{});
    throw e;
  } finally { await context.close(); }
}

mkdirSync(out,{recursive:true});
const browser = await chromium.launch({executablePath:resolveBrowserExecutable(), headless:true});
try {
  const results = [];
  for (const width of [960,360]) {
    const result = await run(browser,width);
    results.push(result);
    console.log(width,result.result,result.errors);
  }
  writeFileSync(join(out,'results.json'),JSON.stringify(results,null,2));
} finally { await browser.close(); }
