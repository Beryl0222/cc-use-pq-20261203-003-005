/** 汇总每时段和各区域的物质去向，并核对不同方案的站点依据。 */
import { area, Mesh, need, number, shared, total, type Rect } from '../grid/mesh.js';
import { PHASES, names } from '../grid/transport.js';
import { Observer } from '../sensors/footprint.js';
import { forecast, type Forecast } from './run.js';
import type { Scenario } from './input.js';
import type { Controls } from '../physics/phase.js';

function tolerance(a:number,b:number) {
  return 1e-9*Math.max(1,Math.abs(a),Math.abs(b));
}

export function balance(value:Forecast) {
  const rows=value.ledger.map(r=>{
    const available=r.before+r.injected, accounted=r.escaped+r.deposited+r.remaining;
    return {step:r.step,available,accounted,discrepancy:available-accounted,
      valid:Math.abs(available-accounted)<=tolerance(available,accounted)};
  });
  const input=rows.length?value.ledger[0].before+total(value.ledger.map(x=>x.injected)):0;
  const output=total(value.field)+total(value.exterior)+total(value.deposited);
  return {rows,totalInput:input,totalOutput:output,totalResidual:input-output,
    valid:rows.every(r=>r.valid)&&Math.abs(input-output)<=tolerance(input,output)};
}

export interface RegionMetrics {
  coverage:number; mass: Record<typeof names[number],number>;
  total:number; frozenShare:number|null; maximum:number|null;
}
export function region(mesh:Mesh, deposition:Float64Array, target:Rect):RegionMetrics {
  need(deposition.length===mesh.size*PHASES,'沉积形状不符');
  const found=new Float64Array(PHASES);
  let support=0;
  let maximum:number|null=null;
  for(const {n,intersection} of mesh.overlap(target)) {
    const cell=mesh.at(n), density=1/area(cell), off=PHASES*n;
    support+=shared(target,cell);
    let frozen=0;
    for(let p=0;p<PHASES;p++) {
      found[p]+=density*intersection*deposition[off+p];
      if(p>0) frozen+=density*deposition[off+p];
    }
    maximum=maximum===null?frozen:Math.max(maximum,frozen);
  }
  const all=total(found);
  return {coverage:Math.min(1,support/area(target)),
    mass:{rain:found[0],wetSnow:found[1],ice:found[2]},total:all,
    frozenShare:all>0?(found[1]+found[2])/all:null,maximum};
}

export function compare(task:Scenario,second:Controls) {
  const options={...task.options,gradient:false};
  const base=forecast({...task,options});
  const alternative=forecast({...task,options,controls:second});
  const rows=base.match.readings.map((first,i)=>{
    const compared=alternative.match.readings[i];
    const delta=first.prediction!==null&&compared.prediction!==null?compared.prediction-first.prediction:null;
    return {key:first.key,window:[first.start,first.end],baseline:first.prediction,
      alternative:compared.prediction,delta,covered:first.coverage,
      lossDelta:first.residual===null||compared.residual===null?null:(compared.residual**2-first.residual**2)/2};
  });
  return {before:base.match.loss,after:alternative.match.loss,rows,
    baselineBalance:balance(base),testBalance:balance(alternative)};
}

export function probe(task:Scenario,key:string,index:number,epsilon:number) {
  const n=task.initial.length;
  need(index>=0&&index<n&&Number.isInteger(index),'梯度样点超界');
  epsilon=number(epsilon,'扰动尺寸',1e-8,.01);
  const station=task.stations.findIndex(s=>s.key===key);
  need(station>=0,'找不到站点');
  const operator=new Observer(task.mesh,task.stations,task.steps.length,Math.floor(task.options.memory/24));
  need(operator.active[station],'站点覆盖不足');
  const weights=new Float64Array(task.stations.length);
  weights[station]=1;
  const baseline=forecast({...task,options:{...task.options,gradient:true}},{observations:weights});
  const plus=task.initial.slice(),minus=task.initial.slice();
  plus[index]+=epsilon;
  const oneSided=minus[index]<epsilon;
  if(!oneSided) minus[index]-=epsilon;
  const read=(initial:Float64Array)=>forecast({...task,initial,options:{...task.options,gradient:false}})
    .match.readings[station].prediction!;
  const estimate=(read(plus)-read(minus))/(oneSided?epsilon:2*epsilon);
  const derivative=baseline.gradients!.initial[index];
  return {key,index,estimate,derivative,oneSided,absoluteError:Math.abs(estimate-derivative)};
}
