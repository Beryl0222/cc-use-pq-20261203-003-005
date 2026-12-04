import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {forecast} from '../src/forecast/run.js';
import {scenario} from '../src/forecast/input.js';
import {synthetic} from '../src/forecast/sample.js';
import {balance,compare} from '../src/forecast/quality.js';
import {direction} from '../src/forecast/sensitivity.js';
import {transposeIdentity} from '../src/forecast/identity.js';
import {readRules} from '../src/fit/calibrate.js';
import {continueFit,persistFit,resumeFrom} from '../src/storage/training.js';
import {saveRun,reproduce} from '../src/storage/runs.js';
import {attributable,readAttribution} from '../src/sensors/localization.js';
import {buildProposal,acceptProposal,recomputeProposal,updateContract,
  checkContinuation,invalidate,scenarioFromProposal} from '../src/update/proposal.js';
import {readRequest} from '../src/update/request.js';

const task=scenario(synthetic(7,5,12));
const initial=forecast({...task,options:{...task.options,strategy:'full'}});
const checkpoint=forecast({...task,options:{...task.options,strategy:'checkpoint'}});
assert.ok(balance(initial).valid);
assert.deepEqual(checkpoint.match.readings.map(v=>v.state),
  ['scored','scored','scored','scored','unobserved','outside']);
assert.ok(checkpoint.budget.peak<initial.budget.peak);
const tight=forecast({...task,options:{...task.options,memory:checkpoint.budget.peak}});
assert.equal(tight.budget.strategy,'checkpoint');
assert.deepEqual(tight.field,initial.field);
assert.deepEqual(tight.gradients,initial.gradients);
assert.deepEqual(tight.ledger,initial.ledger);
const drift=direction(task,{field:'surface',step:2,index:5},1e-5,{});
assert.ok(drift.absoluteError<1e-5);
const check=transposeIdentity(task,{controls:{freeze:1,warm:.1,moisture:-2}},{});
assert.ok(check.relativeError<1e-11);
const source=attributable(task,readAttribution({region:[0,0,3,3],phase:'ice'},task));
assert.ok(source.consistent);
assert.ok(source.entries[0].regionMass>0);
const pad=await mkdtemp(join(tmpdir(),'winter-accept-'));
try {
  const storage=join(pad,'original.json');
  const digest=await saveRun(storage,task,forecast(task));
  const read=await reproduce(storage);
  assert.ok(read.consistent&&read.digest===digest);
  const rules=readRules({rounds:2});
  const first=continueFit(task,rules);
  const progress=join(pad,'calibration.json');
  await persistFit(progress,first);
  const second=continueFit(task,rules,await resumeFrom(progress,task,rules));
  assert.ok(second.stages[1].loss<first.stages[0].loss);
  const comparison=compare(task,second.stages[1].controls);
  assert.ok(comparison.after<comparison.before);
  assert.ok(comparison.baselineBalance.valid&&comparison.testBalance.valid);
  // 发布窗更新：候选、接受、独立复算，以及补报失效但保留旧承诺。
  const entries=[];
  for(let step=4;step<task.steps.length;step++)
    for(let cell=0;cell<task.mesh.size;cell++)
      for(let phase=0;phase<3;phase++) {
        const v=task.steps[step].injection[cell*3+phase];
        entries.push({step,cell,phase,low:0,high:v*5+1});
      }
  const updateReq={label:'验收更新',publishStep:4,controlStep:4,entries,
    addQuota:10,removeQuota:10,stations:['坡西雨量','坡东冻雨'],
    controls:[{name:'warm',low:-4,high:4},{name:'freeze',low:-4,high:4}],
    rules:{rounds:3,epsilon:1e-3,lineTrials:12}};
  const candidate=buildProposal(task,updateReq).proposal;
  assert.ok(candidate.feasible&&candidate.balanced);
  assert.ok(candidate.changes.every(c=>c.step>=4));
  const acceptedUpdate=acceptProposal(task,updateReq,candidate);
  assert.ok(acceptedUpdate.head);
  const replay=recomputeProposal(scenarioFromProposal(task,acceptedUpdate),acceptedUpdate);
  assert.ok(replay.consistent&&replay.balanced);
  const nextReq={...updateReq,stations:['坡西雨量','坡东冻雨','中段混合']};
  const continuation=checkContinuation(acceptedUpdate,
    updateContract(task,readRequest(nextReq,task)));
  assert.equal(continuation.valid,false);
  const marked=invalidate(acceptedUpdate,updateContract(task,readRequest(nextReq,task)));
  assert.equal(marked.status,'invalidated');
  assert.equal(marked.head,acceptedUpdate.head);
  console.log(JSON.stringify({mass:'conserved',stations:tight.match.scored,
    budget:tight.budget.peak,gradient:'matched',source:'reconstructed',
    calibration:comparison.after,steps:second.stages[1].steps.length,artifact:'replayed',
    update:{feasible:candidate.feasible,replay:replay.consistent,
      invalidated:marked.status==='invalidated',commitment:'preserved'}}));
} finally {
  await rm(pad,{recursive:true,force:true});
}
