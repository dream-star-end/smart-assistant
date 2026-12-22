// Exercise the compiled stream decoder without exposing a file picker in chat.
// Only the selected 4096 points leave the browser; verify.py checks every row.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export async function checkTraceWorker(page, directory, script) {
  const result = await page.evaluate(async url => {
    const worker = new Worker(url, { type:"module" });
    const send = job => new Promise((resolve,reject) => {
      const timeout = setTimeout(() => reject(new Error("Trace worker timed out")), 60000);
      worker.onerror = e => { clearTimeout(timeout); reject(new Error(e.message)); };
      worker.onmessage = ({data}) => {
        if (data.kind === "progress") return;
        clearTimeout(timeout);
        resolve(data);
      };
      worker.postMessage(job);
    });
    try {
      const chunks = ["t (ms),Voltage\r\n"];
      for (let i=0; i<1_000_000; i+=10000) {
        const rows = Array.from({length:10000}, (_,j) => {
          const n = i+j;
          return n + "," + (n === 901234 ? 177 : n%37-18);
        });
        chunks.push(rows.join("\r\n")+"\r\n");
      }
      const load = await send({ kind:"load", file:new File(chunks,"measures.csv") });
      if (load.kind !== "frame") throw new Error(load.message || "No trace frame");
      const {total,max} = load.frame;
      const csv = await send({ kind:"csv", start:max.i-2048, end:max.i+2047 });
      if (csv.kind !== "csv") throw new Error(csv.message || "No result");
      const bad = await send({ kind:"load", file:new File(["x,y\n1,2\n3,=1+1"],"invalid.csv") });
      return { total, max, csv:await csv.blob.text(), rejected:bad.kind === "error" };
    } finally {
      worker.terminate();
    }
  }, script);
  assert.equal(result.total, 1_000_000);
  assert.deepEqual(result.max, {i:901234, x:901234, y:177});
  assert.equal(result.rejected, true);
  assert.equal(result.csv.trim().split(/\r?\n/).length, 4097);
  writeFileSync(join(directory,"million.csv"), result.csv);
}
