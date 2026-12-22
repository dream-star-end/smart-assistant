// Opt-in QA: runs only disposable synthetic jobs on an explicitly supplied local image.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import Docker from 'dockerode';
import { scienceRemover } from '../../packages/commercial/src/compute-pool/scienceArchive.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScienceRunner } from '../../packages/commercial/src/research/compute/runner.js';

async function main() {
  const image = process.argv[2];
  assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/);
  const docker = new Docker({socketPath:'/var/run/docker.sock'});
  const dir = await mkdtemp(join(tmpdir(), 'oc-science-qa-'));
  const create = () => createScienceRunner({docker,image,dispose:scienceRemover(dir)});
  const plans = [
    ['python', `import json, csv, os, time, socket
assert os.getuid() != 0
assert set(i[1] for i in socket.if_nameindex()) <= {'lo'}
assert not os.path.exists('/var/run/docker.sock')
assert 'OC_SESSION_KEY' not in os.environ
print('PROGRESS 32', flush=True)
time.sleep(2)
with open('result.csv','w') as f:
 f.write('x,y\\n')
 a=json.load(open('params.json'))['gain']
 for x,y in list(csv.reader(open('input.csv')))[1:]:
  f.write(f"{x},{int(y)*a}\\n")`],
    ['octave', `p=jsondecode(fileread("params.json"));
d=dlmread('input.csv',',',1,0);
f=fopen('result.csv','w');fprintf(f,'x,y\\n');fprintf(f,'%d,%d\\n',[d(:,1),p.gain*d(:,2)]');fclose(f);`],
    ['python', 'import time;time.sleep(3600)'],
    ['python', 'raise ValueError("sample_error")'],
  ] as const;
  for (const [i,[engine,script]] of plans.entries()) {
    const id=randomUUID();
    const client=create();
    try {
      await client.start(id,{engine,script,params:{gain:3},inputCsv:'x,y\n1,2\n2,4\n'});
      const obj = await docker.getContainer('oc-science-'+id).inspect();
      assert.equal(obj.HostConfig.ReadonlyRootfs,true);
      assert.equal(obj.HostConfig.NetworkMode,'none');
      assert.equal(obj.Mounts.some(m=>m.Type==='bind'||m.Type==='volume'),false);
      assert.ok(!JSON.stringify(obj.Config).includes(script));
      assert.ok(obj.HostConfig.Memory>0 && obj.HostConfig.NanoCpus>0);
      const another=create(); // fresh adapter, no in-memory state
      let state=await another.inspect(id);
      if(i===2) {
        assert.equal(state.state,'running');
        console.log('cancel running',engine);
        continue;
      }
      const seen = new Set<number>();
      for(let t=0;t<180 && ['starting','running'].includes(state.state);t++){
        if(state.progress) seen.add(state.progress);
        await wait(300);
        state=await another.inspect(id);
      }
      console.log(engine, state, 'progress', [...seen]);
      assert.ok(state.startedAt);
      if(i===3) {assert.equal(state.state,'failed');assert.match(state.error??'', /sample_error/);}
      else {
        assert.equal(state.state,'completed');
        assert.equal(state.resultCsv,'x,y\n1,6\n2,12\n');
      }
    } finally {
      await client.remove(id);
      assert.equal((await client.inspect(id)).state,'missing');
    }
  }
}
main().catch(err=>{console.error(err);process.exitCode=1});
