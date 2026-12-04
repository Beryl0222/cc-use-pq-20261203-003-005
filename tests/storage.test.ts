import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {scenario} from '../src/forecast/input.js';
import {forecast} from '../src/forecast/run.js';
import {synthetic} from '../src/forecast/sample.js';
import {readRules} from '../src/fit/calibrate.js';
import {parseFile,canonical,pack,writeFile as writeDocument} from '../src/storage/files.js';
import {readRun,reproduce,saveRun} from '../src/storage/runs.js';
import {continueFit,persistFit,resumeFrom} from '../src/storage/training.js';

const exec=promisify(execFile);
async function scratch(t:import('node:test').TestContext) {
  const dir=await mkdtemp(join(tmpdir(),'winter-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return (name:string)=>join(dir,name);
}

test('封存相同气象步与上游权重，指纹和实际重算一致',async t=>{
  const path=await scratch(t);
  const file=path('result.json');
  const input=scenario(synthetic(5,4,6));
  const seed={exterior:Float64Array.of(0,1,1)};
  const run=forecast(input,seed);
  const checksum=await saveRun(file,input,run,seed);
  const current=await readRun(file);
  assert.equal(current.digest,checksum);
  assert.deepEqual(current.seed.exterior,seed.exterior);
  assert.deepEqual(current.source.field,[...run.field]);
  const proof=await reproduce(file);
  assert.equal(proof.digest,checksum);
  assert.equal(proof.consistent,true);
  assert.deepEqual(proof.differences,[]);
  assert.ok(proof.summary.balanced);
});

test('读取标识损坏失败，重算标明内容相同但数值错误的字段',async t=>{
  const path=await scratch(t);
  const file=path('result.json');
  const task=scenario(synthetic(4,3,6));
  await saveRun(file,task,forecast(task));
  const original=JSON.parse(await readFile(file,'utf-8'));
  original.body.output.field[0]+=2;
  await writeDocument(file,original);
  await assert.rejects(readRun(file),/指纹/);
  await writeDocument(file,pack('winter-run',original.body));
  const report=await reproduce(file);
  assert.equal(report.consistent,false);
  assert.deepEqual(report.differences,['field']);
  await writeFile(file,Buffer.of(0xff,0xfe,0));
  await assert.rejects(parseFile(file),/UTF-8/);
  assert.throws(()=>canonical({root:Infinity}),/无穷/);
});

test('续拟合保持同一气象和参数前件，拒绝丢步、改变观测或规则',async t=>{
  const path=await scratch(t);
  const task=scenario(synthetic(5,3,6));
  const rules=readRules({rounds:2});
  const first=continueFit(task,rules);
  const file=path('fit.json');
  await persistFit(file,first);
  const revived=await resumeFrom(file,task,rules);
  assert.deepEqual(revived,first);
  const second=continueFit(task,rules,revived);
  assert.notEqual(second.head,first.head);
  assert.equal(second.stages.length,2);
  assert.equal(second.stages[1].startIndex,first.stages[0].steps.length);
  assert.ok(second.stages[1].loss<first.stages[0].loss);
  await assert.rejects(resumeFrom(file,task,readRules({rounds:3})),/合同/);
  const neg={...task,initial:task.initial.map(x=>x*1.2)};
  await assert.rejects(resumeFrom(file,neg,rules),/合同/);
  const broken={...first.stages[0],startIndex:3,steps:[]};
  await writeDocument(file,pack('winter-fit',{...first,stages:[broken]}));
  await assert.rejects(resumeFrom(file,task,rules),/序号/);
});

test('真实命令行支持输入制品、错误退出以及诊断与续算',async t=>{
  const path=await scratch(t);
  const cli=(...args:string[])=>exec(process.execPath,['dist/src/cli.js',...args]);
  const sample=JSON.parse((await cli('sample',path('input.json'))).stdout);
  assert.equal(sample.steps,10);
  const result=JSON.parse((await cli('run',path('input.json'),path('out.json'))).stdout);
  assert.ok(result.balanced);
  assert.equal(result.observed,4);
  const replay=JSON.parse((await cli('replay',path('out.json'))).stdout);
  assert.equal(replay.digest,result.digest);
  assert.ok(replay.consistent);
  await writeDocument(path('direction.json'),{position:{field:'surface',step:2,index:4},epsilon:.00001});
  const gradient=JSON.parse((await cli('derivative',path('input.json'),path('direction.json'))).stdout);
  assert.ok(gradient.absoluteError<.00001);
  await writeDocument(path('rules.json'),{rounds:2});
  const trained=JSON.parse((await cli('fit',path('input.json'),path('fit.json'),path('rules.json'))).stdout);
  assert.equal(trained.stages,1);
  const next=JSON.parse((await cli('fit',path('input.json'),path('fit.json'),path('rules.json'),path('fit.json'))).stdout);
  assert.equal(next.stages,2);
  assert.notEqual(next.head,trained.head);
  await assert.rejects(cli('replay',path('fit.json')),error=>{
    assert.equal((error as {code:number}).code,1);
    return /制品类型/.test(String(error));
  });
});

test('发布窗更新命令行产出候选、接受并独立复算，补报可标记失效',async t=>{
  const path=await scratch(t);
  const cli=(...args:string[])=>exec(process.execPath,['dist/src/cli.js',...args]);
  await cli('sample',path('input.json'));
  const input=JSON.parse(await readFile(path('input.json'),'utf8'));
  const request={label:'命令行更新',publishStep:4,controlStep:4,entries:[] as any[],
    addQuota:10,removeQuota:10,stations:['坡西雨量','坡东冻雨'],
    controls:[{name:'warm',low:-4,high:4},{name:'freeze',low:-4,high:4}],
    rules:{rounds:3,epsilon:.001,lineTrials:12}};
  for(let step=4;step<input.steps.length;step++)
    for(let cell=0;cell<input.grid.x.length-1;cell++)
      for(let phase=0;phase<3;phase++){
        const v=input.steps[step].injection[cell*3+phase];
        request.entries.push({step,cell,phase,low:0,high:v*5+1});
      }
  await writeDocument(path('request.json'),request);
  const candidate=JSON.parse((await cli('update',path('input.json'),path('request.json'),
    path('proposal.json'))).stdout);
  assert.equal(candidate.status,'candidate');
  assert.ok(candidate.feasible&&candidate.balanced);
  assert.ok(candidate.assessment.length>0);
  const accepted=JSON.parse((await cli('update-accept',path('input.json'),path('request.json'),
    path('proposal.json'))).stdout);
  assert.equal(accepted.status,'accepted');
  assert.ok(accepted.head);
  const replay=JSON.parse((await cli('update-replay',path('input.json'),path('proposal.json'))).stdout);
  assert.ok(replay.consistent&&replay.balanced);
  assert.deepEqual(replay.outside,[]);
  // 补报新站点后标记旧提案失效。
  const nextRequest={...request,stations:['坡西雨量','坡东冻雨','中段混合']};
  await writeDocument(path('request2.json'),nextRequest);
  const invalid=JSON.parse((await cli('update-invalidate',path('input.json'),path('request2.json'),
    path('proposal.json'))).stdout);
  assert.equal(invalid.status,'invalidated');
  assert.equal(invalid.preservedHead,accepted.head);
  // 已发布时段不能登记可编辑条目。
  const bad={...request,entries:[{step:0,cell:0,phase:0,low:0,high:1}]};
  await writeDocument(path('bad.json'),bad);
  await assert.rejects(cli('update',path('input.json'),path('bad.json'),path('bad-out.json')),
    /已发布时段/);
});
