import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Mesh,total} from '../src/grid/mesh.js';
import {Observer,readStations} from '../src/sensors/footprint.js';
import {groups,heldOut} from '../src/sensors/holdout.js';
import {byRegion,byValue,readBands,readGroups,stationTargets} from '../src/sensors/verify.js';
import {ensemble,members,paired,weighted} from '../src/sensors/uncertainty.js';
import {attributable,readAttribution} from '../src/sensors/localization.js';
import {synthetic} from '../src/forecast/sample.js';
import {scenario} from '../src/forecast/input.js';
import {forecast} from '../src/forecast/run.js';
import {batch} from '../src/forecast/batch.js';
import {windows,accumulate} from '../src/forecast/accumulation.js';
import {region,compare} from '../src/forecast/quality.js';
import {fitControls,readRules} from '../src/fit/calibrate.js';
import {close} from './support.js';

function sensor(key:string,region:number[],value:number|null,start=0,end=2,minimum=.55) {
  return {key,region,start,end,minimum,value,sigma:2,phases:[1,0,1]};
}
const order={
  stations:[
    sensor('域内',[0,0,2,1],9),
    sensor('无读数',[0,0,1,1],null,1,2),
    sensor('零读数',[0,0,1,1],0,0,1),
    sensor('域外',[3,0,6,2],0),
  ],
  shape:new Mesh([0,1,3],[0,1]),
};

test('站点按时间半开范围和面积汇总，未知与零具有不同损失口径',()=>{
  const a=order.shape;
  const stations=readStations(order.stations,2);
  const view=new Observer(a,stations,2,100);
  const state=new Float64Array(4);
  const one=Float64Array.of(4,7,2,8,2,4);
  const two=Float64Array.of(2,9,0,6,2,2);
  view.record(0,one,state);
  view.record(1,two,state);
  const out=view.compare(state);
  assert.equal(out.scored,2);
  assert.deepEqual(out.readings.map(v=>v.prediction),[18,2,6,null]);
  assert.deepEqual(out.readings.map(v=>v.state),['scored','unobserved','scored','outside']);
  assert.equal(out.readings[3].coverage,0);
  close(out.loss,(4.5**2+3**2)/2);
  const seed=Float64Array.of(1,1,1,1);
  const step=view.pullback(1,out.readings,seed);
  close(total(step.map((w,i)=>w*two[i])),8);
  assert.throws(()=>new Observer(a,stations,2,1),/预算/);
});

test('区域核对保留查询条件，分值缺口不会被算作零误差',()=>{
  const stations=readStations(order.stations,2);
  const view=new Observer(order.shape,stations,2,100);
  const out=view.compare(Float64Array.of(18,2,6,50));
  const groups=readGroups([{key:'全域',region:[0,0,8,3],start:0,end:2,minimum:.1},
    {key:'早段',region:[0,0,1,1],start:0,end:1,minimum:.3}]);
  const [whole,early]=byRegion(out,stations,groups);
  assert.equal(whole.total,4);
  assert.equal(whole.weight,2);
  assert.deepEqual(whole.states,{scored:2,unobserved:1,outside:1});
  assert.deepEqual(early.keys,['零读数']);
  assert.equal(early.rmse,6);
  const ranges=readBands([{key:'小',min:0,max:6},{key:'中',min:6,max:18}]);
  const values=byValue(out,ranges);
  assert.deepEqual(values.rows.map(r=>r.keys),[['无读数'],['零读数']]);
  assert.deepEqual(values.unassigned,['域内']);
  assert.deepEqual(values.unavailable,['域外']);
  assert.throws(()=>readBands([{key:'一',min:0,max:6},{key:'二',min:5,max:18}]),/不重叠/);
  const replaced=stationTargets(stations,{'域内':null,'无读数':0});
  assert.equal(replaced[0].value,null);
  assert.equal(replaced[1].value,0);
});

test('站点改正不会改变原来的算子位置，训练和核对使用同一权重',()=>{
  const t=scenario(synthetic(5,4,6));
  const base=forecast(t);
  const exact=fitControls(t,readRules({rounds:8,ridge:0,damping:.005}));
  assert.ok(exact.loss<base.match.loss/30);
  assert.equal(exact.informationRank,3);
  assert.ok(exact.errors!.every(v=>Number.isFinite(v)&&v>0));
  assert.ok(exact.iterations.every((r,i)=>i===0||r.loss<exact.iterations[i-1].loss));
  const side=compare(t,exact.controls);
  assert.ok(side.after<side.before);
  assert.deepEqual(side.rows.filter(r=>r.lossDelta===null).map(r=>r.key),['待到读数','格网外']);
  const corrected=forecast({...t,stations:stationTargets(t.stations,{'坡西雨量':null})});
  assert.equal(corrected.match.scored,3);
  assert.equal(corrected.match.readings[0].prediction,base.match.readings[0].prediction);
  assert.equal(corrected.match.readings[0].state,'unobserved');
});

test('分组核验阻断重叠测站进入训练，域外组没有误差',()=>{
  const t=scenario(synthetic(5,4,6));
  const plan={spatial:.98,temporal:.98,maxGroups:15};
  const sections=groups(t.stations,plan);
  assert.ok(sections.length>2);
  assert.equal(sections.flat().length,5);
  const out=heldOut(t,readRules({rounds:2}),plan);
  assert.equal(out.expect,5);
  assert.equal(out.eligible,4);
  for(const stage of out.folds) {
    assert.ok(stage.checks.every(r=>!stage.trained.includes(r.key)));
  }
  const outside=out.folds.flatMap(stage=>stage.checks).find(x=>x.key==='格网外');
  assert.deepEqual(outside,{key:'格网外',baseline:null,adjusted:null,change:null});
  assert.ok(Number.isFinite(out.checkedRMSE));
});

test('不规则空间时间累计覆盖守恒，不等待范围外无输入',()=>{
  const t=scenario(synthetic(5,4,8));
  const output=forecast(t);
  const box=[0,0,t.mesh.x.at(-1)!,t.mesh.y.at(-1)!];
  const plan=windows([{key:'全窗',start:0,end:8,box,threshold:2},
    {key:'前半',start:0,end:4,box,threshold:2},
    {key:'后半',start:4,end:8,box,threshold:2},
    {key:'远侧',start:0,end:8,box:[80,80,90,90],threshold:0}],8);
  const [all,first,second,miss]=accumulate(t,plan);
  assert.equal(all.history.length,8);
  assert.equal(all.coverage,1);
  close(all.total!,total(output.deposited));
  close(first.total!+second.total!,all.total!);
  assert.ok(all.crossing!==null&&all.crossing<4);
  assert.equal(miss.total,null);
  assert.equal(miss.crossing,null);
  assert.deepEqual(miss.history,[]);
  close(region(t.mesh,output.deposited,plan[0].box).total,all.total!);
});

test('统计成员以独立权重汇总，低覆盖保留未知质量',()=>{
  const summary=weighted([{value:2,weight:1},{value:4,weight:3}],5,3);
  close(summary.mean!,3.5);
  close(summary.probability!,.75);
  close(summary.weight,.8);
  close(summary.unknown,.2);
  assert.deepEqual([summary.lower,summary.upper],[2,4]);
  const t=scenario(synthetic(4,4,5));
  const original=members([{key:'常温',weight:3,controls:{}},{key:'湿冷',weight:2,controls:{freeze:-2}}]);
  const newOrder=members([{key:'湿冷',weight:2,controls:{freeze:-2}},{key:'常温',weight:3,controls:{}}]);
  const mixed=ensemble(t,original,1);
  const comparisons=paired(t,original,newOrder,1);
  assert.equal(mixed.stations.at(-1)!.mean,null);
  assert.equal(mixed.stations.at(-1)!.unknown,1);
  assert.equal(comparisons[0].difference.mean,0);
  assert.equal(comparisons.at(-1)!.difference.mean,null);
  assert.throws(()=>paired(t,original,newOrder.slice(0,1),1),/共享/);
});

test('线性归因重建站点预测，从初始和每次入流各自回溯',()=>{
  const t=scenario(synthetic(6,4,5));
  const q=readAttribution({region:[0,0,2,2],phase:'ice',station:'坡东冻雨'},t);
  const before=attributable(t,q);
  assert.ok(before.consistent);
  assert.equal(before.entries.length,6);
  assert.equal(before.entries[0].where,'initial');
  assert.ok(before.entries.some(x=>x.where==='injected'&&x.regionMass>0));
  close(total(before.entries.map(x=>x.share!)),1);
  const range=attributable(t,readAttribution({region:[0,0,2,2],phase:'ice'},t));
  assert.ok(range.consistent);
  assert.notEqual(before.actual,range.actual);
  const invalid=readAttribution({region:[0,0,2,2],phase:'ice',station:'格网外'},t);
  assert.throws(()=>attributable(t,invalid),/覆盖不足/);
});

test('批预算为优先任务留足空间，失败后其他题按选项处理',()=>{
  const t=scenario(synthetic(6,4,7));
  const duties=[
    {key:'次要',input:t,priority:0},
    {key:'超预算',input:{...t,options:{...t.options,memory:1024}},priority:7},
    {key:'优先',input:t,priority:10},
  ];
  const direct=forecast(t);
  const limit=direct.budget.peak+direct.budget.resident+100;
  const out=batch(duties,{budget:limit,onFailure:'continue',keep:'full'});
  assert.deepEqual(out.order,['优先','超预算','次要']);
  assert.deepEqual(out.entries.map(x=>x.result.status),['computed','limited','computed']);
  assert.ok(out.maximum<=limit);
  assert.equal(out.retained,2*direct.budget.resident);
  const fixed=batch(duties,{budget:limit,onFailure:'stop',keep:'summary'});
  assert.deepEqual(fixed.entries.map(x=>x.result.status),['stopped','limited','computed']);
  assert.equal(fixed.retained,192);
  assert.equal(fixed.entries[2].full,null);
});
