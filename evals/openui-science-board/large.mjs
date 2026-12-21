// Inject a local, deterministic CSV as a file, not a JS array in the application.
// This traverses the File/stream decoder independently of the built-in signal.
import assert from "node:assert/strict";
import { openSync, closeSync, writeSync, unlinkSync, mkdtempSync, rmdirSync } from "node:fs";
import { join } from "node:path";

export async function sampleFile(page, directory) {
  const parent = mkdtempSync(join(directory,"trace-"));
  const file = join(parent, "measures.csv");
  const fd = openSync(file, "wx", 0o600);
  try {
    writeSync(fd, "t (ms),Voltage\r\n");
    for (let i=0; i<1000000; i+=10000) {
      const rows = Array.from({ length:10000 }, (_,j) => {
        const n = i + j;
        return n + "," + (n === 901234 ? 177 : n % 37 - 18);
      });
      writeSync(fd, rows.join("\r\n")+"\r\n");
    }
  } finally { closeSync(fd); }
  const input = page.getByLabel("选择大表 CSV", {exact:true});
  try {
    await input.setInputFiles(file);
    const panel = page.locator('[data-science-traces][data-total="1000000"][aria-busy="false"]');
    await panel.waitFor({ timeout:60000 });
    await panel.getByRole("button", {name:"定位峰值"}).click();
    await page.waitForFunction(() => {
      const d = document.querySelector("[data-science-traces]");
      return d?.dataset.count === "4096" && d.getAttribute("aria-busy") === "false";
    });
    const [dl] = await Promise.all([page.waitForEvent("download"), panel.getByRole("button", {name:"选段 CSV"}).click()]);
    const path = join(directory,"million.csv");
    await dl.saveAs(path);
    await panel.getByRole("button",{name:"释放数据"}).click();
    assert.equal(await page.locator("svg[data-trace-plot]").count(),0);
    await input.setInputFiles({name:"invalid.csv",mimeType:"text/csv",buffer:Buffer.from("x,y\n1,2\n3,=1+1")});
    await page.locator("[data-science-traces] [role=alert]").waitFor();
    await page.getByRole("button",{name:"释放数据",exact:true}).click();
  } finally { unlinkSync(file); rmdirSync(parent); }
}
