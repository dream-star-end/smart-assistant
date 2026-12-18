// Offline browser fixture: no external server, hardware or real permissions.
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || "playwright-core");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const token = "fixture";
const origin = "http://127.0.0.1:38900";
const wait = ms => new Promise(resolve => setTimeout(resolve,ms));

test("stream is read-only by default; touch, freshness, AI confirmation and teardown", async t => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH,
    args:["--disable-background-networking"]});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:1100,height:796},hasTouch:true});
  page.setDefaultTimeout(6000);
  const image = Buffer.from(await page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width=480; c.height=800;
    c.getContext("2d").fillRect(0,0,480,800);
    return c.toDataURL().split(",")[1];
  }), "base64");
  let state = {state:"live",control:true,busy:false,plan:["点按巡检地点","确认结果"],step:0,total:2,
    remaining:180,code:"ok"};
  const actions=[],errors=[];
  let fault="", reject=false, count=0;
  page.on("pageerror", e=>errors.push(e.message));
  page.on("console", msg=>{if (/content security policy/i.test(msg.text())) errors.push(msg.text());});
  await page.route("**/*",async route=>{
    const req = route.request(), url = new URL(req.url()), p=url.pathname;
    if (url.origin !== origin || url.search) {errors.push("unexpected request");return route.abort();}
    if (req.method()==="GET") {
      const file = {"/view/local":"cast.html","/cast.css":"cast.css","/cast.js":"cast.js"}[p];
      if (!file) return route.fulfill({status:404});
      return route.fulfill({contentType:{"html":"text/html; charset=utf-8","css":"text/css",
        "js":"application/javascript"}[file.split(".")[1]], headers:{
        "content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'"},
        body:readFileSync(path.join(__dirname,file),"utf8").replace("__CAST_TOKEN__",token)});
    }
    if (req.method()!=="POST" || req.headers()["x-cast-token"]!==token ||
        req.headers()["content-type"]!=="application/json") {
      errors.push("missing grant");return route.abort();
    }
    if (p==="/status") return route.fulfill({json:state});
    if (p==="/frame") {
      const {after} = req.postDataJSON();
      if (!Number.isSafeInteger(after) || after>count) errors.push("cursor");
      await wait(115);
      if (fault==="offline") return route.abort();
      if (fault==="busy") return route.fulfill({status:409});
      return route.fulfill({headers:{"X-Frame":String(++count)},contentType:"image/png",
        body:fault==="invalid"?Buffer.from("invalid"):image});
    }
    if (p==="/action") {
      const data = req.postDataJSON();
      actions.push(data);
      if (reject) return route.fulfill({status:409});
      if (data.op==="run") state.state="running";
      return route.fulfill({json:{ok:true}});
    }
    errors.push("unknown route");return route.abort();
  });
  await page.goto(origin+"/view/local");
  const screen = page.locator("#screen"), control = page.locator("#control");
  const active = () => page.waitForSelector("#control:enabled");
  const locked = async () => {
    await screen.waitFor({state:"hidden"});
    assert.equal(await screen.evaluate(el=>el.width),0);
    assert.equal(await control.getAttribute("aria-pressed"),"false");
  };
  const tap = async (x,y) => {
    const box=await screen.boundingBox();
    await page.touchscreen.tap(box.x+box.width*x,box.y+box.height*y);
  };
  await screen.waitFor();
  await active();
  await tap(.5,.5);
  assert.equal(actions.length,0);
  await control.click();
  await tap(.25,.75);
  await active();
  assert.equal(actions[0].op,"tap");
  assert.ok(Math.abs(actions[0].x-120)<3 && Math.abs(actions[0].y-600)<3);
  const b=await screen.boundingBox();
  await page.mouse.move(b.x+b.width*.5,b.y+b.height*.75);
  await page.mouse.down();
  const frozen=await page.innerText("#frame");
  await wait(450);
  await page.mouse.move(b.x+b.width*.4,b.y+b.height*.25);
  assert.equal(await page.innerText("#frame"),frozen);
  await page.mouse.up();
  await active();
  const swipe=actions[1];
  assert.equal(swipe.op,"swipe");
  assert.equal("帧 "+swipe.frame,frozen);
  assert.ok(Math.abs(swipe.x-240)<3 && Math.abs(swipe.y-600)<3 &&
            Math.abs(swipe.x2-192)<3 && Math.abs(swipe.y2-200)<3);
  await page.click("[data-dir=up]");
  await active();
  assert.deepEqual({...actions[2],frame:1},{op:"swipe",frame:1,x:240,y:560,x2:240,y2:240});
  reject=true;
  await page.click("#back");
  await locked();
  reject=false;
  await active();
  assert.equal(actions.filter(a=>a.op==="back").length,1);
  await control.click();
  await page.evaluate(()=>window.dispatchEvent(new Event("blur")));
  await locked();
  await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
  await active();
  for (const mode of ["busy","invalid","offline"]) {
    await control.click();
    fault=mode;
    await locked();
    fault="";
    await active();
  }
  await page.setViewportSize({width:340,height:720});
  await active();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await control.click();
  await tap(.5,.25);
  await active();
  const mobile=actions.at(-1);
  assert.equal(mobile.op,"tap");
  assert.ok(Math.abs(mobile.x-240)<4 && Math.abs(mobile.y-200)<4);
  assert.ok(await page.isDisabled("#run"));
  await page.check("#review");
  await page.evaluate(()=>{document.getElementById("run").click();document.getElementById("run").click();});
  await page.waitForSelector("#mode:text-is('AI 操作中')");
  assert.ok(await control.isDisabled());
  assert.equal(actions.filter(a=>a.op==="run").length,1);
  await page.click("#stop");
  await locked();
  assert.deepEqual(actions.at(-1),{op:"stop"});
  assert.deepEqual(errors,[]);
});
