// Synthetic handset only. node scenario.test.cjs
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || "playwright-core");
const path = require("node:path");
const {readFileSync} = require("node:fs");
const http = require("node:http");
const assert = require("node:assert/strict");
const files = Object.fromEntries(["lab.css","lab.js","index.html"].map(
  name=>[name,readFileSync(path.join(__dirname,name),"utf8")]));
(async () => {
  const calls=[], errors=[];
  let pixels = 0, mode = "normal", id = 0, consumed = 0, control = false;
  let frames;
  const server = http.createServer(async(req,res)=>{
    const send = (type,body,status=200) => {
      res.writeHead(status,{"Content-Type":type,"Cache-Control":"no-store",
        "Content-Security-Policy":"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'"});
      res.end(body);
    };
    if(req.method==="GET"){
      const name=req.url==="/"?"index.html":req.url.substring(1);
      if (!Object.hasOwn(files,name)) return send("text/plain","",404);
      return send({"index.html":"text/html;charset=utf-8","lab.js":"text/javascript","lab.css":"text/css"}[name],files[name]);
    }
    if(req.headers.authorization!=="Bearer fixture")return send("application/json","{}",403);
    let raw="";
    for await(const chunk of req)raw+=chunk;
    const data=JSON.parse(raw);
    const op=req.url.slice(5);
    calls.push({op,data});
    let payload={ok:true};
    if(op==="status")payload={remaining:240,target:"android",app:"org.example.demo",control,device:"private-id",online:true,mode:"usb",installed:false,artifact:null};
    else if(op==="control")control=data.enabled;
    else if(op==="frame"){
      res.setHeader("X-Frame",String(++id));
      return send("image/png",frames[pixels]);
    }
    else if(op==="input"){
      if(!control || String(id)!==data.frame || consumed===id || mode==="offline")
        return send("application/json","{}",409);
      consumed=id;
      pixels=mode==="mismatch"?2:1;
    } else if(op!=="stop")errors.push(op);
    send("application/json",JSON.stringify(payload));
  });
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH||undefined});
  const page=await browser.newPage({viewport:{width:1050,height:900}});
  page.setDefaultTimeout(15000);
  const url="http://127.0.0.1:"+server.address().port;
  page.on("pageerror",e=>errors.push(e.message));
  page.on("request",r=>{if(!r.url().startsWith(url+"/")&&!r.url().startsWith("blob:"))errors.push(r.url());});
  const count=()=>calls.filter(x=>x.op==="input").length;
  const active=()=>page.waitForSelector("#screen.interactive img");
  const arm=async()=>{
    await page.click("#preview");
    await page.click("#control");
    await active();
  };
  const download=async(selector)=>{
    const req=page.waitForEvent("download");
    await page.click(selector);
    const item=await req;
    const stream=await item.createReadStream();
    let text="";
    for await(const chunk of stream)text+=chunk;
    return JSON.parse(text);
  };
  const read=async(expected,code,n)=>{
    await page.waitForFunction(()=>!document.querySelector("#testReport").disabled);
    await page.waitForFunction(()=>document.querySelector("#preview").textContent==="开始预览");
    const data=await download("#testReport");
    assert.deepEqual(data,{schema:"clarvy.device-test/1",target:"android",state:expected,
      steps:2,executed:n,failedStep:expected==="passed"?0:n+1,code});
    console.log(expected,code,n);
  };
  const play=async()=>{
    await page.check("#consentPlan");
    await page.click("#playPlan");
  };
  const upload=async(data)=>{
    await page.setInputFiles("#planFile",{name:"plan.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(data))});
  };
  try{
    await page.goto(url+"/#fixture");
    frames=(await page.evaluate(()=>["green","blue","red"].map(color=>{
      const c=document.createElement("canvas");c.width=300;c.height=550;
      const ctx=c.getContext("2d");ctx.fillStyle=color;ctx.fillRect(0,0,300,550);
      return c.toDataURL().split(",")[1];
    }))).map(b=>Buffer.from(b,"base64"));
    await arm();
    assert(await page.isDisabled("#playPlan"));
    await page.click("#recordPlan");
    // A refresh disables input while replacing the frame. Only gesture on the
    // enabled surface, not the old image retained during that transition.
    await page.click("#screen.interactive img");
    await page.waitForFunction(()=>!document.querySelector("#finishPlan").disabled);
    await page.click("#finishPlan");
    await page.waitForFunction(()=>document.querySelectorAll("#steps li").length===2);
    const open=()=>page.click("#scenario summary");
    await open();
    const plan = await download("#savePlan");
    assert.equal(plan.steps.length,2);
    assert.equal(plan.steps[1].kind,"check");
    assert(plan.steps[0].guard!==plan.steps[1].guard);
    assert.equal(count(),1);
    assert(await page.isDisabled("#playPlan"));
    pixels=0;
    await play();
    await read("passed","ok",2);
    assert.equal(count(),2);
    pixels=2;
    await arm();await play();
    await read("blocked","device_unavailable",0);
    assert.equal(count(),2);
    mode="mismatch";pixels=0;
    await arm();await play();await read("failed","visual_mismatch",1);
    assert.equal(count(),3);
    mode="normal";pixels=0;
    await arm();await play();
    await page.click("#haltPlan");
    await read("blocked","cancelled",0);
    assert.equal(count(),3);
    await arm();await play();
    await page.evaluate(()=>window.dispatchEvent(new Event("blur")));
    await read("blocked","cancelled",0);
    assert.equal(count(),3);
    await page.click("#erasePlan");
    for(const bad of [
      {...plan,app:"wrong.app"},{...plan,target:"harmony"},{...plan,url:"abc"},
      {...plan,steps:[{...plan.steps[0],x:-1},plan.steps[1]]},
      {...plan,steps:[{...plan.steps[0],kind:"install"},plan.steps[1]]},
      {...plan,steps:[plan.steps[0]]}]){
      await upload(bad);
      await page.waitForFunction(()=>document.querySelector("#notice").textContent.includes("用例格式不符"));
      assert.equal(await page.locator("#steps li").count(),0);
    }
    await upload(plan);
    await page.waitForFunction(()=>document.querySelectorAll("#steps input").length===2);
    await arm();
    assert.equal(count(),3);
    await page.locator("#steps input").first().check();
    assert(await page.isDisabled("#consentPlan"));
    await page.locator("#steps input").last().check();
    await play();
    await read("passed","ok",2);
    assert.equal(count(),4);
    assert.equal(await page.locator("#steps input:checked").count(),0);
    assert.equal(new Set(calls.filter(c=>c.op==="input").map(c=>c.data.frame)).size,4);
    await page.setViewportSize({width:350,height:780});
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await page.click("#end");
    assert.deepEqual(errors,[]);
    console.log("PASS: explicit recording/consent, fresh-token success, wrong start fenced, mismatch, stop, blur, strict import, per-step authorization, anonymous report, mobile layout");
  }catch(err){
    console.error(err.stack.slice(-1300),await page.locator("body").innerText().catch(()=>"no body"),errors);
    process.exitCode=1;
  }finally{
    await browser.close();
    server.close();
  }
})().catch(err=>{console.error(err);process.exitCode=1});
