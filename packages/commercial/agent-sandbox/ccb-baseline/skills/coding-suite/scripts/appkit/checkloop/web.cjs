"use strict";
// Node 20+, trusted Playwright/Chromium on an isolated worker. Never launches a project command.
// The origin exists only in Chromium request interception: no HTTP listener or live backend.
const fs = require("node:fs");
const path = require("node:path");
const {setTimeout: sleep} = require("node:timers/promises");
const ORIGIN = "http://127.0.0.1:41783";
const MIME = {".html":"text/html; charset=utf-8",".css":"text/css",".js":"text/javascript",
  ".svg":"image/svg+xml",".png":"image/png",".webp":"image/webp",".woff2":"font/woff2",
  ".ico":"image/x-icon",".webmanifest":"application/manifest+json",".json":"application/json"};
const CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "connect-src 'self'; img-src 'self' data: blob:; font-src 'self'; manifest-src 'self'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; worker-src 'none'";
const SELECTOR = /^(?:[.#]?[a-zA-Z_][\w-]*(?:\[(?:type|data-testid|name)=[\w-]+\])?)(?: [.#]?[a-zA-Z_][\w-]*){0,3}$/;
function must(ok) { if (!ok) throw new Error("invalid"); }
function keys(row,...expected) {
  must(row && typeof row==="object" && !Array.isArray(row) &&
    Object.keys(row).length===expected.length && expected.every(k=>Object.hasOwn(row,k)));
}
function select(value) {
  must(typeof value==="string" && value.length<=128 && SELECTOR.test(value));
}
function suite(data) {
  keys(data,"schema","cases");
  must(data.schema==="clarvy.web-test/1" && Array.isArray(data.cases) && data.cases.length>=1 && data.cases.length<=12);
  const ids = new Set();
  for (const item of data.cases) {
    keys(item,"id","steps");
    must(typeof item.id==="string" && /^[a-z][a-z0-9_-]{0,39}$/.test(item.id) && !ids.has(item.id));
    ids.add(item.id);
    must(Array.isArray(item.steps) && item.steps.length>=1 && item.steps.length<=24);
    let asserted = false;
    for (const s of item.steps) {
      switch (s.op) {
        case "reload": keys(s,"op"); continue;
        case "click": case "doubleSubmit": keys(s,"op","selector"); break;
        case "submitThenClick":
          keys(s,"op","selector","next"); select(s.next); break;
        case "assertCount":
          keys(s,"op","selector","count");
          must(Number.isSafeInteger(s.count) && s.count>=0 && s.count<=10000);
          asserted=true; break;
        case "fill": case "assertText": case "assertValue":
          keys(s,"op","selector","value");
          must(typeof s.value==="string" && s.value.length<=4096);
          if (s.op!=="fill") asserted=true;
          break;
        default: must(false);
      }
      select(s.selector);
    }
    must(asserted && item.steps.at(-1).op.startsWith("assert"));
  }
  return data.cases;
}
function checked(p) {
  must(path.isAbsolute(p) && path.resolve(p)===p && fs.realpathSync(p)===p);
  return p;
}
function read(p, max) {
  const st = fs.lstatSync(p);
  must(st.isFile() && st.nlink===1 && st.size<=max);
  const fd = fs.openSync(p,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW||0) | (fs.constants.O_NONBLOCK||0));
  try {
    const cur = fs.fstatSync(fd);
    must(cur.isFile() && cur.ino===st.ino && cur.dev===st.dev && cur.size===st.size);
    const buf = Buffer.alloc(st.size);
    must(fs.readSync(fd,buf,0,buf.length,null)===buf.length);
    return buf;
  } finally { fs.closeSync(fd); }
}
function snapshot(root) {
  const files = new Map();
  let left = 32*1024**2, entries=0;
  function visit(dir, rel, depth) {
    must(depth<=10 && fs.lstatSync(checked(dir)).isDirectory());
    for (const file of fs.readdirSync(dir,{withFileTypes:true})) {
      must(++entries<=1024 && !file.name.startsWith(".") && !/[\\/:?#\x00-\x1f]/.test(file.name));
      const p = path.join(dir,file.name), id = rel+"/"+file.name;
      if (file.isDirectory()) { visit(p,id,depth+1); continue; }
      const ext = path.extname(file.name).toLowerCase();
      must(file.isFile() && Object.hasOwn(MIME,ext));
      const body = read(checked(p), left);
      left -= body.length;
      files.set(id,{body,contentType:MIME[ext]});
    }
  }
  visit(root,"",0);
  must(files.has("/index.html"));
  return files;
}
async function assertion(locator,s) {
  const end = Date.now()+2000;
  let since = null;
  // Require a stable result, not a transient count during an asynchronous write.
  do {
    const count = await locator.count();
    let equal = count===s.count;
    if (s.op!=="assertCount") {
      equal = count===1 && await locator.isVisible() &&
        (s.op==="assertText" ? (await locator.innerText()).trim() : await locator.inputValue())===s.value;
    }
    if (!equal) since=null;
    else if (since===null) since=Date.now();
    else if (Date.now()-since>=100) return true;
    await sleep(50);
  } while (Date.now()<end);
  return false;
}
async function steps(context,files,items,device,save) {
  let error = "";
  const page = await context.newPage();
  page.setDefaultTimeout(2500);
  page.on("pageerror",()=>{ error="page_error"; });
  page.on("crash",()=>{ error="page_crash"; });
  context.on("page",p=>{ error="popup_denied"; void p.close().catch(()=>{}); });
  await context.route(/.*/,async route=>{
    const req = route.request(), u = new URL(req.url());
    let file;
    try { file=files.get(decodeURIComponent(u.pathname==="/" ? "/index.html" : u.pathname)); }
    catch { file=null; }
    if (u.origin!==ORIGIN || u.username || u.password || req.method()!=="GET") {
      error="request_denied"; return route.abort();
    }
    if (!file) return route.fulfill({status:404,body:""});
    return route.fulfill({...file,headers:{"Content-Security-Policy":CSP,
      "X-Content-Type-Options":"nosniff","Cache-Control":"no-store"}});
  });
  await page.goto(ORIGIN+"/");
  if(device) {
    const metrics = await page.evaluate(()=>[screen.width,screen.height,navigator.maxTouchPoints>0]);
    if (metrics[0]!==device[0] || metrics[1]!==device[1] || metrics[2]!==device[2]) return "viewport_mismatch";
  }
  for (const s of items) {
    if (error) return error;
    if (s.op==="reload") { await page.reload(); continue; }
    const locator = page.locator("css="+s.selector);
    if (s.op==="click") await locator.click();
    else if (s.op==="fill") await locator.fill(s.value);
    else if (s.op==="doubleSubmit" || s.op==="submitThenClick") {
      // Both events must run in a single JS task, before IndexedDB completion.
      await locator.evaluate((form,next)=>{
        form.requestSubmit();
        if (next===null) form.requestSubmit();
        else document.querySelector(next).click();
      },s.next??null);
    } else if (!await assertion(locator,s)) {
      return error || ({assertCount:"assert_count",assertText:"assert_text",assertValue:"assert_value"})[s.op];
    }
  }
  if(save && !error) await page.screenshot({path:"first-case.png", type:"png",timeout:2000});
  return error || "ok";
}
async function one(browser,files,item,device,save) {
  const context = await browser.newContext({serviceWorkers:"block",acceptDownloads:false,
    hasTouch:device?.[2]||false, isMobile:device?.[2]||false,
    viewport:{width:device?.[0]||390,height:device?.[1]||844}});
  let timer, code;
  try {
    code = await Promise.race([
      steps(context,files,item.steps,device,save),
      new Promise(resolve=>{ timer=setTimeout(()=>resolve("case_timeout"),10000); })
    ]);
  } catch { code="action_failed"; }
  finally { clearTimeout(timer); await context.close(); }
  return {id:item.id,passed:code==="ok",code};
}
const profiles={phone:[390,844,true],tablet:[820,1180,true],desktop:[1440,900,false]};
let closed=true;
async function main() {
  delete process.env.DEBUG;
  delete process.env.PWDEBUG;
  const checks = [];
  let browser, code="invalid_suite";
  try {
    const [dir,plan,profile,capture] = process.argv.slice(2);
    must(process.argv.length===4 || (Object.hasOwn(profiles,profile) &&
      (process.argv.length===5 || (process.argv.length===6 && capture==="capture"))));
    const cases = suite(JSON.parse(read(checked(plan),128*1024).toString("utf8")));
    code="invalid_artifact";
    const files=snapshot(dir);
    code="runtime_unavailable";
    const {PLAYWRIGHT_CORE_PATH:pw,CHROMIUM_PATH:exe} = process.env;
    must((!pw || path.isAbsolute(pw)) && (!exe || path.isAbsolute(exe)));
    const {chromium} = require(pw || "playwright-core");
    code="browser_unavailable";
    closed=false;
    browser=await chromium.launch({headless:true,executablePath:exe||undefined,timeout:15000,
      args:["--disable-background-networking","--disable-component-update","--disable-sync",
        "--disable-extensions","--proxy-server=127.0.0.1:0","--proxy-bypass-list=<-loopback>",
        "--host-resolver-rules=MAP * ~NOTFOUND","--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]});
    code="browser_interrupted";
    for (const item of cases) checks.push(await one(browser,files,item,profiles[profile],capture && !checks.length));
    const failed=checks.some(c=>!c.passed);
    return {state:failed?"failed":"passed",checks,code:failed?"checks_failed":"ok"};
  } catch { return {state:"blocked",checks,code}; }
  finally { if (browser) await browser.close().then(()=>{closed=true;},()=>{}); }
}
main().then(report=>{
  if (process.argv[4]) Object.assign(report,{profile:process.argv[4],closed});
  process.stdout.write(JSON.stringify(report)+"\n");
  process.exitCode={passed:0,failed:1,blocked:2}[report.state];
});
