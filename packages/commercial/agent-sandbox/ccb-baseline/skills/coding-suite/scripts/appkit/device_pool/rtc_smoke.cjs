"use strict";
const {chromium}=require(process.env.PLAYWRIGHT_CORE_PATH),fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const sleep=ms=>new Promise(ok=>setTimeout(ok,ms));
async function main(url,dir) {
  const b=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,
    args:["--disable-background-networking","--disable-dev-shm-usage"]});
  const page=await b.newPage({viewport:{width:1150,height:960}});
  await page.addInitScript(()=>{
    window.receivers=[];
    const RT=window.RTCPeerConnection;
    window.RTCPeerConnection=class extends RT{constructor(...args){super(...args);window.receivers.push(this);}};
  });
  let gets=0,actions=0;
  const cursors=[];
  page.on("request",r=>{
    if(new URL(r.url()).pathname==="/frame" && r.method()==="POST") cursors.push(r.postDataJSON().after);
  });
  page.on("response",r=>{
    const route=new URL(r.url()).pathname;
    if(route==="/rtc"||route==="/action"||r.status()>=400)console.log('endpoint',route.startsWith('/view/')?'page':route,r.status());
    if(route==="/frame"&&r.status()===200)gets++;
    if(route==="/action"&&r.request().postDataJSON().op!=="stop")actions++;
  });
  page.on("pageerror",x=>console.log('page error',x.name));
  try{
    await page.goto(url);
    await page.waitForSelector("#screen:visible",{timeout:28000});
    if(dir)await page.screenshot({path:path.join(dir,"original.png"),fullPage:true});
    await page.click("#rtc",{timeout:5000});
    await page.waitForFunction(()=>document.querySelector('#video').videoWidth>0&&!document.querySelector('#video').hidden,null,{timeout:23000});
    await page.waitForFunction(()=>document.querySelector('#state').textContent==="WebRTC 视频");
    console.log('video connected');
    const stats=async()=>page.evaluate(async()=>{
      const c=window.receivers.at(-1), all=await c.getStats();
      const r=[...all.values()].find(x=>x.type==='inbound-rtp'&&x.kind==='video');
      return {connected:c.connectionState,codec:all.get(r.codecId)?.mimeType,
        decoded:r.framesDecoded,bytes:r.bytesReceived,width:r.frameWidth,height:r.frameHeight,
        received:r.packetsReceived,lost:r.packetsLost,at:Math.round(performance.now())};
    });
    const first=await stats(),startGets=gets;
    assert.equal(first.connected,"connected");assert.equal(first.codec,"video/VP8");
    assert(await page.isDisabled('#control'));
    assert(await page.isHidden('#screen'));
    await sleep(dir?18500:3200);
    const final=await stats();
    assert.equal(final.connected,'connected');
    if(dir)assert.deepEqual([final.width,final.height],[480,800]);
    assert(final.decoded>first.decoded&&final.bytes>first.bytes);
    assert.equal(gets,startGets);
    const display=await page.textContent("#stats");
    assert.match(display,/实显 [0-9]+\.[0-9] fps/);
    assert(parseFloat(display.split("实显 ")[1])>0);
    if(!dir){
      assert.match(await page.textContent("#rtcNotice"),/已核验 2 帧，非重复 1 帧/);
      assert(await page.isVisible("#linkStats"));
      for (const [key,expected] of [["ceiling","24 fps"],["verified","86 ms"],["sent","127 ms"]]){
        assert.equal(await page.textContent("#"+key),expected);
      }
      await page.waitForFunction(()=>/^\d+\.\d fps$/.test(document.getElementById("decoded").textContent),null,{timeout:4000});
      for (const width of [390,1280]){
        await page.setViewportSize({width,height:844});
        assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        assert(await page.isDisabled("#control"));
      }
    }
    const metrics={first,final,display,controlFrameRequests:gets-startGets,fps:(final.decoded-first.decoded)*1000/(final.at-first.at)};
    console.log(JSON.stringify(metrics));
    if(dir){
      await page.screenshot({path:path.join(dir,'video.png'),fullPage:true});
      fs.writeFileSync(path.join(dir,'rtc-metrics.json'),JSON.stringify(metrics,null,2));
    }
    cursors.length=0;
    await page.click('#rtc');
    await page.waitForSelector('#screen:visible',{timeout:14000});
    assert.equal(await page.evaluate(()=>window.receivers.at(-1).connectionState),"closed");
    assert.equal(await page.evaluate(()=>document.querySelector('#video').srcObject),null);
    assert.doesNotMatch(await page.textContent('#stats'),/实显/);
    assert(await page.isHidden("#linkStats"));
    assert.equal(cursors[0],0,"return to the freshest verified original, not the pre-video cursor");
    assert.equal(actions,0);
    console.log('returned to verified frame');
  }catch(x){
    console.log("rtc test failed",x.name,await page.locator('#rtcNotice').textContent().catch(()=>"closed"));
    if(dir) await page.screenshot({path:path.join(dir,'debug.png'),fullPage:true}).catch(()=>{});
    process.exitCode=1;
  }finally{
    await page.click("#stop",{timeout:3000}).catch(()=>{});
    await sleep(600); await b.close();
  }
}
if(require.main===module){
  require("node:readline").createInterface({input:process.stdin}).once("line",url=>main(url,process.argv[2]).catch(err=>{console.log(err.name);process.exit(1)}));
}
