/** 同一输运几何内，沿选定气象扰动传播前向方向导数。 */
import { list, need, number, object, total, vector } from '../grid/mesh.js';
import {PHASES} from '../grid/transport.js';
import type {Atmosphere,Controls} from './phase.js';
import {Advance,sumInPlace} from '../forecast/advance.js';
import type {Scenario,Forcing} from '../forecast/input.js';
import {controlsAt} from '../forecast/input.js';
import {layout} from '../forecast/budget.js';
import {routeFor} from '../forecast/run.js';
import {Observer} from '../sensors/footprint.js';

type ArrayDirection=Float64Array;
export interface ForceDirection {
  injection?:ArrayDirection; fallout?:ArrayDirection; surface?:ArrayDirection;
  aloft?:ArrayDirection; humidity?:ArrayDirection;
}
export interface Direction {
  initial?:Float64Array;
  controls?:Partial<Controls>;
  steps?:ForceDirection[];
}

function quality(x:Float64Array|undefined,length:number) {
  need(!x || x.length===length && x.every(Number.isFinite),
    '物理场方向尺寸无效或含非有限数');
}

function response(x:number,duration:number) {
  const exp=Math.exp(-Math.abs(x));
  const top=1+exp;
  const probability=(x>=0?1:exp)/top;
  const base=Math.exp(-duration*probability);
  return {value:-Math.expm1(-duration*probability),slope:duration*base*exp/(top*top)};
}

function convert(air:Atmosphere,controls:Controls,mass:Float64Array,derivative:Float64Array,
  field:ForceDirection,parameters:Partial<Controls>) {
  const out=new Float64Array(mass.length);
  const {aloft,surface,humidity,duration}=air;
  for(let i=0;i<surface.length;i++) {
    const j=i*PHASES;
    const warm=aloft[i]+controls.warm, cold=surface[i]+controls.freeze;
    const moist=humidity[i]+controls.moisture;
    const warmDot=(parameters.warm??0)+(field.aloft?.[i]??0);
    const coldDot=(parameters.freeze??0)+(field.surface?.[i]??0);
    const moistDot=(parameters.moisture??0)+(field.humidity?.[i]??0);
    const a=response(-cold/1.2+.6*moist,duration),b=response(warm/1.8+.3*moist,duration);
    const c=response(cold/1.1,duration), z=(warm+1)/1.4;
    const u=Math.exp(-Math.abs(z)), glaze=(z>=0?1:u)/(1+u);
    const glazeDerivative=u/((1+u)*(1+u));
    const coldSource=derivative[j]*a.value+mass[j]*a.slope*(-coldDot/1.2+.6*moistDot);
    const releasedSnow=derivative[j+1]*b.value+mass[j+1]*b.slope*(warmDot/1.8+.3*moistDot);
    const meltedIce=derivative[j+2]*c.value+mass[j+2]*c.slope*coldDot/1.1;
    const glazeSlope=mass[j]*a.value*glazeDerivative*warmDot/1.4;
    out[j]=derivative[j]-coldSource+releasedSnow+meltedIce;
    out[j+1]=derivative[j+1]-releasedSnow+coldSource*(1-glaze)-glazeSlope;
    out[j+2]=derivative[j+2]-meltedIce+coldSource*glaze+glazeSlope;
  }
  return out;
}

function settle(forcing:Forcing,original:Float64Array,derivative:Float64Array,delta?:Float64Array) {
  const deposition=new Float64Array(derivative.length);
  const airborne=new Float64Array(derivative.length);
  for(let i=0;i<deposition.length;i++) {
    const remaining=Math.exp(-forcing.air.duration*forcing.fallout[i]);
    deposition[i]=derivative[i]*-Math.expm1(-forcing.air.duration*forcing.fallout[i])
      +original[i]*remaining*forcing.air.duration*(delta?.[i]??0);
    airborne[i]=derivative[i]-deposition[i];
  }
  return {deposition,airborne};
}

function directionInput(f:ForceDirection,size:number) {
  quality(f.fallout,size); quality(f.injection,size);
  quality(f.aloft,size/PHASES); quality(f.surface,size/PHASES); quality(f.humidity,size/PHASES);
}

export function tangent(task:Scenario,change:Direction) {
  const n=task.initial.length;
  quality(change.initial,n);
  need(!change.steps||change.steps.length===task.steps.length,'扰动步数不匹配');
  for(const f of change.steps??[]) directionInput(f,n);
  const params=change.controls??{};
  need(Object.values(params).every(Number.isFinite),'规程扰动必须有限');
  const obs=new Observer(task.mesh,task.stations,task.steps.length,Math.floor(task.options.memory/24));
  const numeric=layout(task.mesh.size,task.steps.length,obs.bytes+n*8*8,{...task.options,gradient:false});
  const station=new Float64Array(task.stations.length);
  const observed=new Float64Array(task.stations.length);
  const deposited=new Float64Array(n),exterior=new Float64Array(PHASES);
  const residual:number[]=[];
  let field=task.initial;
  let derivative=change.initial?.slice()??new Float64Array(n);
  for(const [step,forcing] of task.steps.entries()) {
    const perturb=change.steps?.[step]??{};
    const direction=derivative.slice();
    if(perturb.injection) sumInPlace(direction,perturb.injection);
    const route=routeFor(task,step,numeric);
    const normal=new Advance(forcing,controlsAt(task,step)).run(field,route,step);
    const moved=route.project(direction);
    const phase=convert(forcing.air,controlsAt(task,step),normal.transported,moved.mass,perturb,params);
    const next=settle(forcing,normal.converted,phase,perturb.fallout);
    residual.push(total(direction)-total(moved.escape)-total(next.deposition)-total(next.airborne));
    obs.record(step,next.deposition,station);
    obs.record(step,normal.deposited,observed);
    sumInPlace(deposited,next.deposition);
    sumInPlace(exterior,moved.escape);
    derivative=next.airborne;
    field=normal.airborne;
  }
  const means=obs.compare(observed).readings;
  const stations=means.map((row,i)=>({key:row.key,
    change:row.prediction===null?null:station[i],fitGradient:row.residual===null?null:
    station[i]*row.residual/task.stations[i].sigma}));
  return {ending:derivative,deposited,exterior,stations,residual,
    loss:total(stations.flatMap(v=>v.fitGradient===null?[]:[v.fitGradient]))};
}

export function readDirection(raw:unknown,task:Scenario):Direction {
  const r=object(raw,[],['initial','controls','steps']);
  const output:Direction={};
  const n=task.initial.length;
  if(r.initial!==undefined) output.initial=vector(r.initial,'初始方向',n,-1e6,1e6);
  if(r.controls!==undefined) {
    const x=object(r.controls,[],['warm','freeze','moisture']);
    output.controls={warm:number(x.warm??0,'暖层方向'),freeze:number(x.freeze??0,'地面方向'),
      moisture:number(x.moisture??0,'湿度方向')};
  }
  if(r.steps!==undefined) output.steps=list(r.steps,'步数方向',task.steps.length,task.steps.length,x=>{
    const supplied=object(x,[],['injection','fallout','surface','aloft','humidity']);
    const value:ForceDirection={};
    for(const [name,width] of [
      ['injection',n],['fallout',n],['surface',n/PHASES],['aloft',n/PHASES],['humidity',n/PHASES],
    ] as const) if(supplied[name]!==undefined)value[name]=vector(supplied[name],name,width,-1e6,1e6);
    return value;
  });
  return output;
}
