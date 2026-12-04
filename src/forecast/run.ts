/** 将站点反差沿多时段输运反传，支持有限检查点。 */
import { need, total } from '../grid/mesh.js';
import { PHASES, Route, routing, CapacityError } from '../grid/transport.js';
import { Observer, type Match } from '../sensors/footprint.js';
import { Advance, sumInPlace, type LedgerRow } from './advance.js';
import { fullBudget, layout, sections, type Budget } from './budget.js';
import type { Scenario } from './input.js';
import { controlsAt } from './input.js';

export interface StepAdjoint {
  injection:Float64Array; fallout:Float64Array; surface:Float64Array; aloft:Float64Array; humidity:Float64Array;
}
export interface Gradients {initial:Float64Array; controls:{warm:number;freeze:number;moisture:number}; steps:StepAdjoint[]}
export interface ObjectiveSeed {
  ending?:Float64Array;
  deposited?:Float64Array;
  exterior?:Float64Array;
  observations?:Float64Array;
}
export interface Forecast {
  field:Float64Array; deposited:Float64Array; exterior:Float64Array; ledger:LedgerRow[];
  match:Match; gradients?:Gradients; budget:Budget; largestRoute:number; executions:number; overlaps:number[];
}

export function routeFor(task:Scenario,t:number,plan:Budget) {
  if(plan.routeBudget<0) throw new CapacityError('工作数组和输出已超出预算');
  return routing(task.mesh,task.mesh,task.steps[t].motion,
    Math.max(0,Math.min(20_000_000,Math.floor(plan.routeBudget/12))));
}

function planFor(task:Scenario,obs:Observer):Budget {
  if(task.options.gradient&&task.options.strategy==='auto') {
    const full=fullBudget(task.mesh.size,task.steps.length,obs.bytes,task.options);
    // 先核对宽廊道的稀疏表是否也能同时占用预算。
    if(full.routeBudget>=0) {
      try {
        for(let t=0;t<task.steps.length;t++) routeFor(task,t,full);
        return full;
      } catch(error) {if(!(error instanceof CapacityError))throw error;}
    }
    return layout(task.mesh.size,task.steps.length,obs.bytes,{...task.options,strategy:'checkpoint'});
  }
  return layout(task.mesh.size,task.steps.length,obs.bytes,task.options);
}

function seedArray(value:Float64Array|undefined,length:number) {
  if(value) need(value.length===length && value.every(Number.isFinite),'上游伴随形状或数值不符');
  return value?.slice()?? new Float64Array(length);
}

export function forecast(task:Scenario,seed:ObjectiveSeed={}):Forecast {
  const cells=task.mesh.size, size=cells*PHASES, count=task.steps.length;
  need(task.options.gradient||!Object.keys(seed).length,'上游伴随需要启用反向执行');
  const observers=new Observer(task.mesh,task.stations,count,Math.floor(task.options.memory/24));
  const plan=planFor(task,observers);
  if(plan.routeBudget<0) throw new CapacityError('工作数组和输出已超出预算');
  const aggregate=new Float64Array(size);
  const exterior=new Float64Array(PHASES);
  const readings=new Float64Array(task.stations.length);
  const saved=new Map<number,Float64Array>();
  const ledger:LedgerRow[]=[];
  const overlaps:number[]=[];
  let field=task.initial;
  let maxRoute=0;
  let evaluations=0;
  const step=(value:Float64Array,t:number)=>{
    const route=routeFor(task,t,plan);
    maxRoute=Math.max(maxRoute,route.bytes);
    const operator = new Advance(task.steps[t],controlsAt(task,t));
    evaluations++;
    return {route,operator,parts:operator.run(value,route,t)};
  };
  for(let t=0;t<count;t++) {
    if(plan.strategy==='full' || plan.strategy==='checkpoint'&&t>0&&t%plan.interval===0) saved.set(t,field);
    const {parts,route}=step(field,t);
    overlaps.push((route.bytes-(cells+1)*4-2*cells*8)/12);
    field=parts.airborne;
    ledger.push(parts.ledger);
    sumInPlace(aggregate,parts.deposited);
    sumInPlace(exterior,new Float64Array(parts.ledger.phaseEscape));
    observers.record(t,parts.deposited,readings);
  }
  const match=observers.compare(readings);
  let gradients:Gradients|undefined;
  if(task.options.gradient) {
    let carry=seedArray(seed.ending,size);
    const deposit=seedArray(seed.deposited,size);
    const left=seedArray(seed.exterior,PHASES);
    const coefficients=seed.observations?seedArray(seed.observations,task.stations.length):undefined;
    const partials:StepAdjoint[]=Array(count);
    for(const {start,end} of sections(count,plan.interval).reverse()) {
      const path:Float64Array[]=[];
      if(plan.strategy==='checkpoint') {
        let input=saved.get(start)??task.initial;
        for(let t=start;t<end;t++) {
          path.push(input);
          if(t+1<end) input=step(input,t).parts.airborne;
        }
      }
      for(let t=end-1;t>=start;t--) {
        const input=plan.strategy==='full'?saved.get(t)!:path[t-start];
        const {parts,route,operator}=step(input,t);
        const local=observers.pullback(t,match.readings,coefficients);
        sumInPlace(local,deposit);
        const adjoint=operator.backward(parts,route,carry,local,left);
        carry=adjoint.state;
        partials[t]={injection:carry,fallout:adjoint.fallout,surface:adjoint.surface,
          aloft:adjoint.aloft,humidity:adjoint.humidity};
      }
    }
    gradients={initial:carry,steps:partials,controls:{
      warm:total(partials.map(s=>total(s.aloft))),
      freeze:total(partials.map(s=>total(s.surface))),
      moisture:total(partials.map(s=>total(s.humidity))),
    }};
  }
  return {field,deposited:aggregate,exterior,ledger,match,gradients,
    budget:{...plan,peak:plan.peak+maxRoute-((cells+1)*4+2*cells*8)},
    largestRoute:maxRoute,executions:evaluations,overlaps};
}
