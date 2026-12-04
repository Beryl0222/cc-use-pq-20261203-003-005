/** 为业务窗口累计沉积，支持不驻留所有历史网格的复合统计。 */
import {integer,list,need,number,object,rect,text,total,type Rect} from '../grid/mesh.js';
import {PHASES} from '../grid/transport.js';
import {Advance,sumInPlace} from './advance.js';
import {layout} from './budget.js';
import type {Scenario} from './input.js';
import {controlsAt} from './input.js';
import {region} from './quality.js';
import {routeFor} from './run.js';

export interface Window {key:string;start:number;end:number;box:Rect;falloutThreshold:number}
export function windows(raw:unknown,limit:number) {
  const keys=new Set<string>();
  return list(raw,'用户累计范围',1,120,v=>{
    const d=object(v,['key','start','end','box','threshold']);
    const key=text(d.key,'累计范围');
    need(!keys.has(key),'累计范围编号重复');
    keys.add(key);
    const start=integer(d.start,'起点',0,limit-1);
    return {key,start,end:integer(d.end,'终点',start+1,limit),box:rect(d.box),
      falloutThreshold:number(d.threshold,'累计量阈值',0,1e12)};
  });
}

interface WindowState {
  phase:Float64Array; total:number; max:number; crossing:number|null; coverage:number|null;
  at:{index:number;total:number;ice:number}[];
}

export function accumulate(task:Scenario,windows:Window[]) {
  const states:WindowState[]=windows.map(()=>({phase:new Float64Array(PHASES),total:0,max:0,
    crossing:null,coverage:null,at:[]}));
  const required=windows.reduce((n,w)=>n+32*(w.end-w.start)+160,0);
  const plan=layout(task.mesh.size,task.steps.length,required,{...task.options,gradient:false});
  let field=task.initial;
  for(const [t,f] of task.steps.entries()) {
    const route=routeFor(task,t,plan);
    const next=new Advance(f,controlsAt(task,t)).run(field,route,t);
    field=next.airborne;
    for(let i=0;i<windows.length;i++) {
      const spec=windows[i],row=states[i];
      if(t<spec.start||t>=spec.end) continue;
      const r=region(task.mesh,next.deposited,spec.box),phases=r.mass;
      row.coverage=r.coverage;
      if(!r.coverage) continue;
      sumInPlace(row.phase,Float64Array.of(phases.rain,phases.wetSnow,phases.ice));
      row.total=total(row.phase);
      row.at.push({index:t,total:row.total,ice:row.phase[2]});
      row.max=Math.max(row.max,r.total);
      if(row.crossing===null&&row.total>=spec.falloutThreshold) row.crossing=t;
    }
  }
  return states.map((r,i)=>({
    key:windows[i].key,coverage:r.coverage,window:[windows[i].start,windows[i].end],
    phase:r.coverage?[...r.phase]:null,total:r.coverage?r.total:null,
    crossing:r.crossing,max:r.coverage?r.max:null,history:r.at,
  }));
}
