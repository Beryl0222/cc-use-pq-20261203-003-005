/** 核对指定沉积范围的来源贡献及窗口的一致性。 */
import {integer,need,number,object,rect,total,type Rect} from '../grid/mesh.js';
import { PHASES, names } from '../grid/transport.js';
import { forecast,type ObjectiveSeed } from '../forecast/run.js';
import { Observer,footprint } from './footprint.js';
import type {Scenario} from '../forecast/input.js';

export interface AttributionRequest {
  region:Rect; phase:number; station:number|null;
}

export function readAttribution(raw:unknown,task:Scenario):AttributionRequest {
  const q=object(raw,['region','phase'],['station']);
  need(names.includes(q.phase as typeof names[number]),'未知水相态');
  const station=q.station===undefined?null:task.stations.findIndex(s=>s.key===q.station);
  need(station===null||station>=0,'未知站点');
  return {region:rect(q.region),phase:names.indexOf(q.phase as typeof names[number]),station};
}

interface Attribution {where:string;step:number|null;regionMass:number;share:number|null;cells:number[]}

export function attributable(task:Scenario,query:AttributionRequest) {
  const n=task.initial.length;
  const plan=new Observer(task.mesh,task.stations,task.steps.length,Math.floor(task.options.memory/24));
  const selection=footprint(task.mesh,query.region,Math.floor(task.options.memory/24));
  const options={...task.options,gradient:true};
  const seed:ObjectiveSeed={};
  const weights=new Float64Array(n);
  if(query.station===null) {
    for(let i=0;i<selection.ids.length;i++) weights[selection.ids[i]*PHASES+query.phase]=selection.coefficients[i];
    seed.deposited=weights;
    seed.observations = new Float64Array(task.stations.length);
  } else {
    need(plan.active[query.station],'站点覆盖不足，不能核对来源');
    seed.observations = new Float64Array(task.stations.length);
    seed.observations[query.station]=1;
  }
  const run=forecast({...task,options},seed);
  const {gradients}=run;
  need(gradients,'来源贡献需要梯度');
  const actual=query.station===null?total(run.deposited.map((v,i)=>v*weights[i])):
    run.match.readings[query.station].prediction!;
  function summary(where:string,step:number|null,grad:Float64Array,mass:Float64Array):Attribution {
    const subtotal=new Float64Array(n/PHASES);
    for(let i=0;i<grad.length;i++) subtotal[Math.floor(i/PHASES)]+=mass[i]*grad[i];
    const amount=total(subtotal);
    return {where,step,regionMass:amount,share:actual>0?amount/actual:null,cells:[...subtotal]};
  }
  const entries=[summary('initial',null,gradients.initial,task.initial),
    ...task.steps.map((r,i)=>summary('injected',i,gradients.steps[i].injection,r.injection))];
  const residual=actual-total(entries.map(v=>v.regionMass));
  return {actual,coverage:query.station===null?selection.coverage:plan.maps[query.station].coverage,
    residual,consistent:Math.abs(residual)<1e-9*Math.max(1,actual),entries};
}
