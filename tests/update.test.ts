import assert from 'node:assert/strict';
import {test} from 'node:test';
import {synthetic} from '../src/forecast/sample.js';
import {scenario,controlsAt} from '../src/forecast/input.js';
import {forecast} from '../src/forecast/run.js';
import {balance} from '../src/forecast/quality.js';
import {cappedSimplex,projectFeasible,maxViolation,assertFeasible} from '../src/update/projection.js';
import {readRequest,applyInjection,injectionGroups} from '../src/update/request.js';
import {buildProposal,acceptProposal,recomputeProposal,updateContract,
  checkContinuation,invalidate,scenarioFromProposal,loadAnyProposal} from '../src/update/proposal.js';
import {pack,unpack,writeFile,parseFile} from '../src/storage/files.js';
import {sensitivityAudit} from '../src/update/attribution.js';
import {close} from './support.js';

function entriesFrom(task:ReturnType<typeof scenario>,fromStep:number,spread=5) {
  const entries:Record<string,number>[]=[];
  for(let step=fromStep;step<task.steps.length;step++)
    for(let cell=0;cell<task.mesh.size;cell++)
      for(let phase=0;phase<3;phase++) {
        const v=task.steps[step].injection[cell*3+phase];
        entries.push({step,cell,phase,low:0,high:v*spread+1});
      }
  return entries;
}
function baseRequest(task:ReturnType<typeof scenario>,over:Record<string,unknown>={}) {
  return {label:'测试更新',publishStep:4,controlStep:4,entries:entriesFrom(task,4),
    addQuota:12,removeQuota:12,
    stations:['坡西雨量','坡东冻雨','中段混合'],
    controls:[{name:'warm',low:-4,high:4},{name:'freeze',low:-4,high:4}],
    rules:{rounds:4,epsilon:1e-3,lineTrials:14},...over};
}

test('约束投影同时满足元素界、每步与全局增减额度且不改变符号',()=>{
  const stepOf=Uint32Array.of(0,0,1,1);
  const low=new Float64Array(4).fill(-5), high=new Float64Array(4).fill(5);
  const g={stepOf,low,high,stepAdd:Float64Array.of(1,1),stepRemove:Float64Array.of(1,1),
    addQuota:1.5,removeQuota:1.5,stepCount:2};
  let r=projectFeasible(Float64Array.of(.8,.8,.8,.8),g);
  assert.ok(r.feasible&&r.violation===0);
  assert.deepEqual([...r.value].map(v=>+v.toFixed(4)),[.375,.375,.375,.375]);
  r=projectFeasible(Float64Array.of(.8,-.8,.8,-.8),g);
  assert.ok(r.feasible);
  assert.ok(r.value[0]>0&&r.value[1]<0&&r.value[2]>0&&r.value[3]<0);
  // 已可行点保持，零点保持。
  r=projectFeasible(Float64Array.of(.2,-.2,.3,-.3),g);
  assert.deepEqual([...r.value],[.2,-.2,.3,-.3]);
  r=projectFeasible(new Float64Array(4),g);
  assert.deepEqual([...r.value],[0,0,0,0]);
  // 元素上界被尊重。
  const g2={...g,high:new Float64Array(4).fill(.5)};
  r=projectFeasible(new Float64Array(4).fill(2),g2);
  assert.ok(r.feasible&&r.value.every(v=>v<=.5+1e-9));
  // cappedSimplex 总和约束。
  const s=cappedSimplex(Float64Array.of(3,3),new Float64Array(2),Float64Array.of(5,5),0,4);
  close(s[0],2,1e-8);close(s[1],2,1e-8);
});

test('无可行解的每步额度在登记时即被拒绝',()=>{
  const task=scenario(synthetic(5,4,8));
  const req=readRequest({label:'坏',publishStep:4,controlStep:8,
    entries:[{step:6,cell:0,phase:0,low:0,high:1}],
    stepAdd:[0,0,0,0,0,0,2,0],addQuota:5,removeQuota:5,
    stations:['坡西雨量'],controls:[]},task);
  assert.throws(()=>assertFeasible(injectionGroups(req,8)),/新增额度超过/);
});

test('更新不触碰已发布时段入流，已发布步控制参数保持基线',()=>{
  const task=scenario(synthetic(5,4,8));
  const request=baseRequest(task);
  const {proposal}=buildProposal(task,request);
  assert.ok(proposal.changes.every(c=>c.step>=4));
  const rebuilt=scenarioFromProposal(task,proposal);
  for(let t=0;t<4;t++) assert.deepEqual(controlsAt(rebuilt,t),task.controls);
  // 未发布步起采用更新参数。
  assert.notDeepEqual(controlsAt(rebuilt,5),task.controls);
  const run=forecast({...rebuilt,options:{...rebuilt.options,gradient:false}});
  assert.ok(balance(run).valid);
});

test('入流与参数联合更新降低损失且全程守住额度和守恒',()=>{
  const task=scenario(synthetic(5,4,8));
  const {proposal}=buildProposal(task,baseRequest(task));
  assert.ok(proposal.feasible&&proposal.balanced);
  assert.ok(proposal.loss.updated<proposal.loss.baseline);
  assert.ok(proposal.addUsed<=12+1e-9&&proposal.removeUsed<=12+1e-9);
  assert.ok(maxViolation(Float64Array.from(proposal.changes,c=>c.delta),
    injectionGroups(readRequest(baseRequest(task),task),8))<=1e-8);
  const rec=recomputeProposal(scenarioFromProposal(task,proposal),proposal);
  assert.equal(rec.status,'verified');
  assert.ok(rec.consistent&&rec.balanced);
  assert.deepEqual(rec.outside,[]);
});

test('联合求解不等同于各站局部修正叠加，共享预算只分配一次',()=>{
  const task=scenario(synthetic(5,4,8));
  const mk=(stations:string[])=>({label:'x',publishStep:4,controlStep:8,
    entries:entriesFrom(task,4),addQuota:10,removeQuota:10,stations,controls:[],
    rules:{rounds:5,epsilon:1e-3,lineTrials:16}});
  const joint=buildProposal(task,mk(['坡西雨量','坡东冻雨'])).proposal;
  const aloneA=buildProposal(task,mk(['坡西雨量'])).proposal;
  assert.ok(joint.addUsed<=10+1e-9&&joint.removeUsed<=10+1e-9);
  const jv=joint.changes.map(c=>c.delta), av=aloneA.changes.map(c=>c.delta);
  assert.ok(jv.some((v,i)=>Math.abs(v-av[i])>1e-10),'联合解应区别于单站局部拟合');
});

test('灵敏度归因把高灵敏值区分为可改入流与已固定物质且份额归一',()=>{
  const task=scenario(synthetic(5,4,8));
  const entries:Record<string,number>[]=[];
  for(let step=6;step<8;step++)for(let cell=0;cell<4;cell++)for(let phase=0;phase<3;phase++){
    const v=task.steps[step].injection[cell*3+phase];
    entries.push({step,cell,phase,low:0,high:v*5+1});
  }
  const req=readRequest({label:'归因',publishStep:4,controlStep:8,entries,
    addQuota:5,removeQuota:5,stations:['坡西雨量','坡东冻雨'],controls:[]},task);
  const audit=sensitivityAudit(task,req);
  for(const row of audit) {
    const sum=Object.values(row.parts).reduce((a,p)=>a+p.share,0);
    close(sum,1,1e-9);
    assert.ok(row.adjustableEntries>0);
    assert.ok(row.parts.fixedPast.share>=0&&row.parts.adjustable.share>=0);
  }
  // 该规程下主要灵敏度落在已固定物质，审核口径应明确标出。
  assert.ok(audit.every(row=>row.parts.adjustable.share<0.5));
});

test('接受冻结链头，独立复算一致；补报新站点使旧提案失效但保留数值与链头',()=>{
  const task=scenario(synthetic(5,4,8));
  const request=baseRequest(task);
  const accepted=acceptProposal(task,request,buildProposal(task,request).proposal);
  assert.ok(accepted.head);
  const before=accepted.changes.map(c=>c.delta);
  const req2=baseRequest(task,{stations:['坡西雨量','坡东冻雨','中段混合','上游校核']});
  const nextContract=updateContract(task,readRequest(req2,task));
  const check=checkContinuation(accepted,nextContract);
  assert.equal(check.valid,false);assert.ok(check.changed);
  const marked=invalidate(accepted,nextContract);
  assert.equal(marked.status,'invalidated');
  assert.equal(marked.head,accepted.head);
  assert.deepEqual(marked.changes.map(c=>c.delta),before);
  // 失效后数值仍可独立复算。
  const rec=recomputeProposal(scenarioFromProposal(task,marked),marked);
  assert.ok(rec.consistent);
});

test('续报在已接受更新之上叠加，旧前件不被偷改',()=>{
  const task=scenario(synthetic(5,4,8));
  const r1=baseRequest(task,{stations:['坡西雨量','坡东冻雨']});
  const p1=acceptProposal(task,r1,buildProposal(task,r1).proposal);
  const afterFirst=scenarioFromProposal(task,p1);
  for(const c of p1.changes)
    close(afterFirst.steps[c.step].injection[c.cell*3+c.phase],c.updated,1e-12);
  const r2=baseRequest(task,{stations:['坡西雨量','坡东冻雨','中段混合']});
  const p2=acceptProposal(afterFirst,r2,buildProposal(afterFirst,r2).proposal);
  assert.notEqual(p2.head,p1.head);
  // 第二轮基线里旧接受值原样保留。
  for(const c of p1.changes)
    close(afterFirst.steps[c.step].injection[c.cell*3+c.phase],c.updated,1e-12);
  assert.ok(recomputeProposal(afterFirst,p2).consistent);
});

test('零水量预算冻结入流，紧预算用满并给出无法核定的明确结论',()=>{
  const task=scenario(synthetic(5,4,8));
  const mk=(addQuota:number,removeQuota:number)=>({label:'b',publishStep:4,controlStep:8,
    entries:entriesFrom(task,4),addQuota,removeQuota,
    stations:['坡西雨量','坡东冻雨'],controls:[],rules:{rounds:3,epsilon:1e-3}});
  const zero=buildProposal(task,mk(0,0)).proposal;
  assert.equal(zero.addUsed,0);assert.equal(zero.removeUsed,0);
  close(zero.loss.updated,zero.loss.baseline,1e-9);
  const tight=buildProposal(task,mk(.05,.05)).proposal;
  close(tight.addUsed,.05,1e-9);
  assert.ok(tight.budgetSaturated);
  assert.match(tight.assessment,/尚无法核定/);
  assert.ok(tight.budgetRemaining.add>=0&&tight.budgetRemaining.remove>=0);
});

test('域外、留空与未知站点被拒绝，参数边界与生效步被强制执行',()=>{
  const task=scenario(synthetic(5,4,8));
  const one={step:4,cell:0,phase:0,low:0,high:10};
  assert.throws(()=>buildProposal(task,{label:'a',publishStep:4,controlStep:8,
    entries:[one],addQuota:5,removeQuota:5,stations:['格网外'],controls:[]}),/覆盖不足/);
  assert.throws(()=>buildProposal(task,{label:'b',publishStep:4,controlStep:8,
    entries:[one],addQuota:5,removeQuota:5,stations:['待到读数'],controls:[]}),/暂无读数/);
  assert.throws(()=>buildProposal(task,{label:'c',publishStep:4,controlStep:8,
    entries:[one],addQuota:5,removeQuota:5,stations:['不存在'],controls:[]}),/未知站点/);
  assert.throws(()=>buildProposal(task,{label:'d',publishStep:5,controlStep:4,
    entries:[],addQuota:1,removeQuota:1,stations:['坡西雨量'],controls:[]}),/已发布时段|控制参数/);
  const fixed=buildProposal(task,{label:'e',publishStep:4,controlStep:4,
    entries:[{step:4,cell:0,phase:0,low:0,high:task.steps[4].injection[0]+2}],
    addQuota:2,removeQuota:2,stations:['坡西雨量'],
    controls:[{name:'warm',low:0.5,high:0.5}],rules:{rounds:3,epsilon:1e-3}}).proposal;
  close(fixed.updatedControls.warm,0.5,1e-9);
  // 求解确定性：同一规程两次结果完全一致。
  const r=baseRequest(task,{stations:['坡西雨量','坡东冻雨']});
  const x=buildProposal(task,r).proposal, y=buildProposal(task,r).proposal;
  assert.deepEqual(x.changes.map(c=>c.delta),y.changes.map(c=>c.delta));
  assert.ok(x.changes.every(c=>c.updated>=0&&Number.isFinite(c.updated)));
});

test('应用入流变更不修改原场景对象，且绝对值始终非负',()=>{
  const task=scenario(synthetic(5,4,8));
  const request=readRequest(baseRequest(task),task);
  const snapshot=task.steps.map(s=>s.injection.slice());
  // 用不超过各条目下界的负增量（最多减到零）与正增量混合，验证绝对量非负。
  const delta=Float64Array.from(request.entries,(e)=>
    e.baseline>0?-Math.min(1e-9,e.baseline):1e-9);
  const changed=applyInjection(task,request.entries,delta);
  assert.notStrictEqual(changed,task);
  task.steps.forEach((s,t)=>assert.deepEqual(s.injection,snapshot[t]));
  assert.ok(changed.steps.every(s=>s.injection.every(v=>v>=0)));
});

test('提案信封可按类型读回，损坏指纹被拒绝',async()=>{
  const task=scenario(synthetic(4,3,6));
  const request=baseRequest(task,{publishStep:3,controlStep:3,
    entries:entriesFrom(task,3),stations:['坡西雨量','坡东冻雨']});
  const {proposal}=buildProposal(task,request);
  const {pack:packDoc,writeFile:writeDoc,parseFile:parseDoc}=await import('../src/storage/files.js');
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'winter-update-'));
  try {
    const file=join(dir,'p.json');
    await writeDoc(file,packDoc('winter-update',proposal));
    const reloaded=await loadAnyProposal(file);
    assert.equal(reloaded.envelope,'winter-update');
    assert.equal(reloaded.proposal.contract,proposal.contract);
    const envelope=packDoc('winter-update',proposal);
    envelope.digest='0'.repeat(64);
    await writeDoc(file,envelope);
    const raw=await parseDoc(file);
    assert.throws(()=>unpack(raw,'winter-update'),/指纹/);
  } finally {await rm(dir,{recursive:true,force:true});}
});
