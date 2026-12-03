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
  console.log(JSON.stringify({mass:'conserved',stations:tight.match.scored,
    budget:tight.budget.peak,gradient:'matched',source:'reconstructed',
    calibration:comparison.after,steps:second.stages[1].steps.length,artifact:'replayed'}));
} finally {
  await rm(pad,{recursive:true,force:true});
}
