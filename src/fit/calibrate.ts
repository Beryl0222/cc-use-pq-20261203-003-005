/** 用同一站点窗口的观测拟合相态参数并保留下一步可重放状态。 */
import { integer, need, number, object, total } from '../grid/mesh.js';
import type { Controls } from '../physics/phase.js';
import type { Scenario } from '../forecast/input.js';
import { forecast, type Forecast } from '../forecast/run.js';
import { dot, gram, rank, solve, standardErrors, zero, type Triple } from './solve.js';

const bounds:Triple=[30,30,15];

export function triple(c:Controls):Triple {
  return [c.warm,c.freeze,c.moisture];
}

export function controlsFrom(a:Triple):Controls {
  return {warm:a[0],freeze:a[1],moisture:a[2]};
}

export interface FitRules {
  rounds:number; backtracks:number; ridge:number; damping:number; tolerance:number; ceiling:number;
}
export interface Iteration {
  index:number; loss:number; score:number; size:number; trials:number; rank:number;
}
export interface Fit {
  controls:Controls; loss:number; iterations:Iteration[]; status:string;
  informationRank:number; errors:number[]|null; active:string[];
}
export function readRules(raw:unknown):FitRules {
  const d=object(raw,[],['rounds','backtracks','ridge','damping','tolerance','ceiling']);
  return {
    rounds:integer(d.rounds??12,'拟合轮数',1,60),
    backtracks:integer(d.backtracks??12,'试步上限',1,24),
    ridge:number(d.ridge??0.002,'正则',0,1e6),
    damping:number(d.damping??0.01,'阻尼',1e-8,1e6),
    tolerance:number(d.tolerance??1e-7,'停止阈值',1e-12,1),
    ceiling:integer(d.ceiling??150,'独立站点上限',1,300),
  };
}

function at(task:Scenario, point:Triple, gradient:boolean) {
  return {...task,controls:controlsFrom(point),options:{...task.options,gradient}};
}

function residual(task:Scenario,point:Triple):Forecast {
  return forecast(at(task,point,false));
}

function penalty(point:Triple,anchor:Triple,rate:number) {
  return .5*rate*total(point.map((v,i)=>(v-anchor[i])**2));
}

function derivative(task:Scenario,point:Triple,run:Forecast,active:number[]) {
  return active.map(index=>{
    const seed=new Float64Array(task.stations.length);
    seed[index]=1/task.stations[index].sigma;
    const g=forecast(at(task,point,true),{observations:seed}).gradients!;
    return triple(g.controls);
  });
}

export function fitControls(task:Scenario,api:FitRules,
  supplied=task.controls, offset=0):Fit {
  const anchor=triple(task.controls);
  let point=triple(supplied);
  const started=residual(task,point);
  const keyed=started.match.readings.flatMap((line,i)=>line.state==='scored'?[i]:[]);
  need(keyed.length>0 && keyed.length<=api.ceiling,'可用观测数量超出拟合口径');
  const active=keyed.map(i=>task.stations[i].key);
  let model=started;
  let previous=model.match.loss+penalty(point,anchor,api.ridge);
  const iterations:Iteration[]=[];
  let result='round-limit';
  for(let round=0;round<api.rounds;round++) {
    const jacobian=derivative(task,point,model,keyed);
    const matrix=gram(jacobian);
    const slope=zero();
    for(let k=0;k<jacobian.length;k++) {
      const residual=model.match.readings[keyed[k]].residual!;
      for(let j=0;j<3;j++) slope[j]+=jacobian[k][j]*residual;
    }
    for(let j=0;j<3;j++) slope[j]+=api.ridge*(point[j]-anchor[j]);
    let change=solve(matrix,slope,api.damping+api.ridge);
    const norm=Math.sqrt(dot(change,change));
    if(norm<api.tolerance) {result='converged';break;}
    if(norm>5) change=change.map(v=>5*v/norm) as Triple;
    let factor=1;
    let accepted=false;
    for(let t=0;t<api.backtracks;t++,factor*=.5) {
      const candidate=point.map((v,i)=>Math.max(-bounds[i],Math.min(bounds[i],v-factor*change[i]))) as Triple;
      const delta=candidate.map((v,i)=>point[i]-v) as Triple;
      const descent=dot(slope,delta);
      if(descent<=0) continue;
      const next=residual(task,candidate);
      const cost=next.match.loss+penalty(candidate,anchor,api.ridge);
      if(cost > previous-1e-4*descent) continue;
      point=candidate; model=next; previous=cost; accepted=true;
      iterations.push({index:offset+iterations.length+1,loss:cost,score:next.match.loss,
        size:Math.sqrt(dot(delta,delta)),trials:t+1,rank:rank(matrix)});
      break;
    }
    if(!accepted) {result='step-limited';break;}
  }
  const curvature=gram(derivative(task,point,model,keyed));
  const informationRank=rank(curvature);
  return {controls:controlsFrom(point),loss:previous,iterations,status:result,informationRank,
    errors:informationRank===3?standardErrors(curvature,api.ridge):null,active};
}
