"use strict";
// node --test web.test.cjs — browser smoke test uses an actual clean Chromium profile.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const os = require("node:os");

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"lab-case-")));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const dist = path.join(root,"dist"), suite = path.join(root,"suite.json");
  fs.mkdirSync(dist);
  fs.writeFileSync(path.join(dist,"index.html"),"<p id=shown>private text</p>");
  return {root,dist, run(cases) {
    fs.writeFileSync(suite,JSON.stringify({schema:"clarvy.web-test/1",cases}));
    const p = spawnSync(process.execPath,[path.join(__dirname,"web.cjs"),dist,suite],
      {encoding:"utf8", timeout:40000});
    assert.doesNotMatch(p.stdout + p.stderr,/private text/);
    return {status:p.status,...JSON.parse(p.stdout)};
  }};
}
const seen = {op:"assertCount",selector:"#shown",count:1};
test("reject paths, code and empty suites before execution",t=>{
  const f = fixture(t);
  for (const cases of [[], [{id:"bad",steps:[]}], [{id:"ok",steps:[seen]},{id:"ok",steps:[seen]}],
    [{id:"bad",steps:[{op:"script",code:"private text"},seen]}],
    [{id:"bad",steps:[{op:"click",selector:"https://example.invalid"},seen]}],
    [{id:"bad",steps:[{op:"click",selector:"#shown"}]}]]) {
    assert.equal(f.run(cases).status,2);
  }
  fs.symlinkSync(f.root,path.join(f.dist,"escape"),"junction");
  assert.equal(f.run([{id:"seen",steps:[seen]}]).state,"blocked");
});
test("a red assertion cannot hide successful later cases",t=>{
  const f = fixture(t);
  const result = f.run([{id:"red",steps:[{...seen,count:2}]},{id:"green",steps:[seen]}]);
  assert.equal(result.status,1);
  assert.deepEqual(result.checks.map(r=>[r.id,r.passed]),[["red",false],["green",true]]);
});
