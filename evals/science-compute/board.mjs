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
const source = ['```openui','root = Col([v])',
  'v = ScienceBoard("计算结果","linked",[],[],[],"","","","","' + id + '")','```'].join('\n');
function fixture() {
  const resultCsv = 'x,y\n'+Array.from({length:128}, (_,i) => [i, Math.sin(Math.PI*i/16)]).join('\n')+'\n';
  const calls = [];
  const job = {id, status:'completed', title:'正弦信号 · 合成样本', engine:'python',progress:100,resultCsv};
  function respond(method,url) {
    calls.push(method+' '+url.pathname+url.search);
    assert.equal(method,'GET');
    assert.equal(url.pathname,api+'/'+id);
    assert.deepEqual([...url.searchParams],[['view','result'],['sessionId','science-local']]);
    return { job };
  }
  return { respond, calls };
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
        if (path.startsWith(api)) return route.fulfill({json:queue.respond(req.method(),url)});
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
    await page.getByText('仅本人可在原对话中查看计算结果。').or(page.locator('[data-openui-fallback]')).first().waitFor();
    assert.equal(await page.locator('[data-openui-fallback]').count(),0);
    assert.equal(await card.count(),0);
    assert.deepEqual(queue.calls,[]);
    await render(true);
    await plot.waitFor();
    const expected=['GET '+api+'/'+id+'?view=result&sessionId=science-local'];
    assert.deepEqual(queue.calls,expected);
    assert.equal(await card.getAttribute('data-count'),'128');
    assert.match(await card.locator('[data-source]').innerText(),/Python · 128 行/);
    assert.ok(await plot.locator('path').count());
    assert.equal(await card.locator('input[type=file],textarea,select,[data-science-compute]').count(),0);
    assert.doesNotMatch(await card.innerText(),/载入结果|计算池|提交计算|调参重算|脚本|导入数据|打开文件/);
    await snap('answer');
    const before=await card.innerText();
    const bounds=await plot.boundingBox();
    const position={x:bounds.width*0.22,y:bounds.height*0.5};
    if (touch) await plot.tap({position}); else await plot.click({position});
    await page.waitForFunction(t=>document.querySelector('[data-science-board]')?.innerText!==t,before);
    await click(button('大图查看'));
    await page.getByRole('dialog',{name:'查看科研图'}).waitFor();
    await click(page.getByRole('button',{name:'返回',exact:true}));
    await render(false);
    await page.getByText('仅本人可在原对话中查看计算结果。').waitFor();
    assert.equal(await card.count(),0);
    assert.deepEqual(queue.calls,expected);
    assert.deepEqual(errors,[]);
    return {width,touch,rows:128,result:'direct-chart-no-setup',requests:queue.calls,errors,offlineHttpFixture:true};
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
