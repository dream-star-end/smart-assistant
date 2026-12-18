"use strict";
// Separate Chromium sender. The private pipe carries a frame-only capability,
// never the viewer token, a filesystem path from the viewer, or ADB access.
const readline=require("node:readline");
const fs=require("node:fs");
const path=require("node:path");

async function publish({origin,key,offer}){
  const pc=new RTCPeerConnection({iceServers:[],bundlePolicy:"max-bundle"});
  window.transmitter=pc;
  const canvas=document.createElement("canvas");
  const ctx=canvas.getContext("2d",{alpha:false,willReadFrequently:true});
  let seq=0,seen=performance.now(),due=0;
  async function next(){
    const abort=new AbortController();
    const timer=setTimeout(()=>abort.abort(),5200);
    try {
      const r=await fetch(origin+"/frame",{method:"POST",credentials:"omit",cache:"no-store",
        redirect:"error",signal:abort.signal,headers:{"X-Cast-Source":key,"Content-Type":"application/json"},
        body:JSON.stringify({after:seq})});
      if(r.status===204 && performance.now()-seen<5500)return false;
      const id=Number(r.headers.get("X-Frame"));
      if(!r.ok || r.headers.get("Content-Type")!=="image/png" ||
         !Number.isSafeInteger(id) || id<=seq) throw Error();
      const blob=await r.blob();
      if(blob.size>4194304)throw Error();
      const frame=await createImageBitmap(blob);
      try {
        if(!seq){canvas.width=frame.width;canvas.height=frame.height;}
        if(frame.width!==canvas.width||frame.height!==canvas.height||frame.width*frame.height>8294400)throw Error();
        // Prefetch/decode a single frame during the pacing interval. Never
        // accumulate a second queue, duplicate a frame or catch up in a burst.
        const delay=due-performance.now();
        if(delay>0)await new Promise(r=>setTimeout(r,Math.ceil(delay)));
        if(seq && pc.connectionState!=="connected")return false;
        ctx.drawImage(frame,0,0);seq=id;seen=performance.now();
        return true;
      } finally { frame.close(); }
    } finally { clearTimeout(timer); }
  }
  if(!await next())throw Error();
  const stream=canvas.captureStream(0), track=stream.getVideoTracks()[0];
  await pc.setRemoteDescription({type:"offer",sdp:offer});
  track.contentHint="motion";
  const tx=pc.getTransceivers()[0];
  if(!tx||pc.getTransceivers().length!==1||tx.receiver.track.kind!=="video")throw Error();
  tx.direction="sendonly";
  await tx.sender.replaceTrack(track);
  const vp8=RTCRtpSender.getCapabilities("video").codecs.filter(c=>c.mimeType==="video/VP8");
  if(!vp8.length)throw Error();
  tx.setCodecPreferences(vp8);
  await pc.setLocalDescription(await pc.createAnswer());
  const limits=tx.sender.getParameters();
  if(limits.encodings?.length) {
    limits.degradationPreference="maintain-resolution";
    limits.encodings[0].maxFramerate=24;
    limits.encodings[0].maxBitrate=2500000;
    await tx.sender.setParameters(limits);
  }
  if(pc.iceGatheringState!=="complete")await new Promise(resolve=>{
    const timer=setTimeout(resolve,1800);
    pc.onicegatheringstatechange=()=>{if(pc.iceGatheringState==="complete"){clearTimeout(timer);resolve();}};
  });
  const answer=pc.localDescription.sdp.split("\r\n").filter(l=>
    !l.startsWith("a=candidate:")||/ udp \d+ [a-z0-9.-]+ \d+ typ host(?: |$)/i.test(l)).join("\r\n");
  if(!answer.includes("a=candidate:")||!answer.includes("a=sendonly"))throw Error();
  window.pushFrames=async()=>{
    const deadline=performance.now()+12000;
    try{
      while(pc.connectionState!=="connected"){
        if(performance.now()>deadline||["failed","closed"].includes(pc.connectionState))throw Error();
        await new Promise(r=>setTimeout(r,100));
      }
      do {
        track.requestFrame();
        due=performance.now()+1000/24;
        while(pc.connectionState==="connected" && !await next()) { /* bounded long poll */ }
      } while(pc.connectionState==="connected");
    }finally{track.stop();pc.close();}
  };
  return answer;
}

async function main(){
  const rl=readline.createInterface({input:process.stdin,terminal:false});
  const line=await new Promise(resolve=>rl.once("line",resolve));
  const conf=JSON.parse(line);
  if(!/^http:\/\/127\.0\.0\.1:[0-9]{4,5}$/.test(conf.origin))throw Error();
  const {PLAYWRIGHT_CORE_PATH:lib,CHROMIUM_PATH:exe}=process.env;
  if(![lib,exe].every(s=>s&&path.isAbsolute(s)&&fs.existsSync(s)))throw Error();
  const {chromium}=require(lib);
  const browser=await chromium.launch({headless:true,executablePath:exe,
    args:["--disable-background-networking","--disable-dev-shm-usage",
          "--disable-background-timer-throttling","--disable-renderer-backgrounding"]});
  let closing=false;
  const stop=async()=>{if(closing)return;closing=true;await browser.close().catch(()=>{});process.exit(0);};
  process.once("SIGTERM",stop);rl.once("close",stop);
  try{
    const page=await browser.newPage({serviceWorkers:"block"});
    await page.route("**/*",async route=>{
      const request=route.request(),url=request.url();
      if(url===conf.origin+"/source"&&request.method()==="GET"){
        return route.fulfill({contentType:"text/html",body:"<!doctype html><title>Source</title>"});
      }
      if(url===conf.origin+"/frame"&&request.method()==="POST")return route.continue();
      return route.abort();
    });
    await page.goto(conf.origin+"/source");
    const answer=await page.evaluate(publish,conf);
    process.stdout.write(JSON.stringify({answer})+"\n");
    await page.evaluate(()=>window.pushFrames());
  }finally{await stop();}
}
main().catch(()=>process.exit(2));
