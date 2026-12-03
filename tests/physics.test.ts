import assert from 'node:assert/strict';
import {test} from 'node:test';
import {total} from '../src/grid/mesh.js';
import {scenario} from '../src/forecast/input.js';
import {forecast} from '../src/forecast/run.js';
import {synthetic} from '../src/forecast/sample.js';
import {balance,probe} from '../src/forecast/quality.js';
import {direction} from '../src/forecast/sensitivity.js';
import {transposeIdentity} from '../src/forecast/identity.js';
import {Conversion} from '../src/physics/phase.js';
import {Settling} from '../src/physics/loss.js';
import {CapacityError} from '../src/grid/transport.js';
import {close} from './support.js';

test('冷暖层、湿度和相态分配之和各自保持非负守恒',()=>{
  const source=Float64Array.of(4,2,1,4,2,1,4,2,1);
  const air={surface:Float64Array.of(-12,9,-12),aloft:Float64Array.of(4,4,-14),
             humidity:Float64Array.of(.8,.4,.8),duration:1.6};
  const op=new Conversion(air,{warm:0,freeze:0,moisture:0});
  const mixed=op.forward(source);
  for(let i=0;i<3;i++)close(total(mixed.subarray(i*3,i*3+3)),7);
  assert.ok(mixed.every(x=>x>=0));
  assert.ok(mixed[2]>mixed[5]);
  assert.ok(mixed[2]>mixed[8]);
  assert.ok(mixed[3]>mixed[0]);
  const constant=op.backward(source,new Float64Array(9).fill(1));
  constant.state.forEach(value=>close(value,1));
  assert.equal(total(constant.air.surface),0);
  assert.equal(total(constant.air.aloft),0);
  assert.equal(total(constant.air.humidity),0);
});

test('零沉积、衰减和沉积读数权重一起参与伴随',()=>{
  const intensity=Float64Array.of(0,.5,20);
  const input=Float64Array.of(2,3,1.5);
  const run=new Settling(intensity,.5);
  const out=run.forward(input);
  assert.equal(out.airborne[0],2);
  assert.equal(out.deposited[0],0);
  close(out.airborne[1],3*Math.exp(-.25));
  close(out.deposited[2],1.5*(1-Math.exp(-10)));
  const sink=Float64Array.of(3,-1,4),keep=Float64Array.of(1,0,0);
  const adjoint=run.backward(input,{airborne:keep,deposited:sink});
  close(total(adjoint.mass.map((value,i)=>value*input[i])),
    total(out.airborne.map((value,i)=>value*keep[i]))+total(out.deposited.map((value,i)=>value*sink[i])));
  close(adjoint.intensity[0],2);
  assert.ok(adjoint.intensity[1]<0);
  assert.ok(adjoint.intensity[2]>0);
});

test('多步守恒包含起始、入流、相态沉积及按相态记账的出界',()=>{
  const task=scenario(synthetic(6,4,8));
  const result=forecast(task);
  const ledger=balance(result);
  assert.ok(ledger.valid);
  assert.equal(ledger.rows.length,8);
  close(total(task.initial)+total(task.steps.map(s=>total(s.injection))),ledger.totalInput);
  close(total(result.field)+total(result.exterior)+total(result.deposited),ledger.totalOutput);
  assert.ok(total(result.exterior)>0);
  assert.ok(result.exterior.every(x=>x>0));
  assert.ok(result.deposited.every(x=>x>=0));
  for(let i=1;i<result.ledger.length;i++) close(result.ledger[i].before,result.ledger[i-1].remaining);
});

test('检查点和完整前件在紧预算下返回逐元素相同的梯度',()=>{
  const t=scenario(synthetic(9,6,16));
  const full=forecast({...t,options:{...t.options,strategy:'full'}});
  const compact=forecast({...t,options:{...t.options,strategy:'checkpoint'}});
  assert.ok(compact.budget.peak<full.budget.peak);
  const small=forecast({...t,options:{...t.options,memory:compact.budget.peak+2}});
  assert.equal(small.budget.strategy,'checkpoint');
  assert.ok(small.budget.peak<=small.budget.limit);
  assert.deepEqual(small.field,full.field);
  assert.deepEqual(small.deposited,full.deposited);
  assert.deepEqual(small.gradients,full.gradients);
  assert.deepEqual(small.match,full.match);
  assert.ok(small.executions>full.executions);
  assert.throws(()=>forecast({...t,options:{...t.options,memory:compact.budget.peak-1}}),CapacityError);
});

test('温度、入流及沉积率的差分与非零站点权重回传一致',()=>{
  const t=scenario(synthetic(4,3,6));
  const delta=Float64Array.from(t.initial,(_,i)=>(i%4-1)/20);
  const seed={ending:delta,exterior:Float64Array.of(.22,-.37,.4)};
  for(const field of ['initial','injection','fallout','surface','aloft','humidity'] as const) {
    const result=direction(t,{field,step:2,index:4},1e-5,seed);
    assert.ok(result.absoluteError<2e-5,`${field} ${result.absoluteError}`);
  }
  const initial=probe(t,'坡西雨量',0,1e-5);
  close(initial.estimate,initial.derivative,1e-7);
  assert.throws(()=>probe(t,'格网外',0,1e-5),/覆盖不足/);
});

test('前向方向与伴随内积一致，覆盖多时段、出流及未知观测',()=>{
  const t=scenario(synthetic(4,4,7));
  const size=t.initial.length;
  const field=Float64Array.from({length:size},(_,i)=>(i%7-3)/100);
  const scalar=Float64Array.from({length:t.mesh.size},(_,i)=>i/80);
  const change={initial:field,controls:{warm:1.3,freeze:-.21,moisture:.42},
    steps:t.steps.map((_,i)=>i%2?{injection:field,surface:scalar}:{fallout:field,humidity:scalar,aloft:scalar})};
  const seed={deposited:field,ending:field,exterior:Float64Array.of(.12,.15,-.24),
    observations:Float64Array.of(1,2,1,2,0,10)};
  const known=transposeIdentity(t,change,seed);
  assert.ok(known.relativeError<1e-10);
  assert.ok(known.maxMassResidual<1e-9);
  const loss=transposeIdentity(t,change,{});
  assert.ok(loss.relativeError<1e-10);
  assert.notEqual(loss.output,known.output);
});
