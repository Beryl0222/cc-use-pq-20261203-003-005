/** 以成组的气象扰动比较不同预报方案，而非把同一方案的格点当成独立样本。 */
import { list, need, number, object, text, total } from '../grid/mesh.js';
import type { Scenario } from '../forecast/input.js';
import { controls } from '../forecast/input.js';
import { forecast } from '../forecast/run.js';
import { balance } from '../forecast/quality.js';
import type { Controls } from '../physics/phase.js';

export interface Member {key:string; weight:number; controls:Controls}
export function members(raw:unknown):Member[] {
  const seen=new Set<string>();
  return list(raw,'预报成员',1,80,(entry)=>{
    const row=object(entry,['key','weight','controls']);
    const key=text(row.key,'预报成员');
    need(!seen.has(key),'预报成员重复');
    seen.add(key);
    return {key,weight:number(row.weight,'成员权重',1e-9,1e9),controls:controls(row.controls)};
  });
}

type Sample = { value:number; weight:number };
function quantile(samples:Sample[], level:number) {
  if(!samples.length) return null;
  const size=total(samples.map(x=>x.weight)), cutoff=level*size;
  const sorted=[...samples].sort((a,b)=>a.value-b.value);
  let mass=0;
  for(const s of sorted) {
    mass+=s.weight;
    if(mass>=cutoff) return s.value;
  }
  return sorted.at(-1)!.value;
}

export function weighted(samples:Sample[],registered:number,threshold:number) {
  const sum=total(samples.map(x=>x.weight));
  need(sum<=registered+1e-8*Math.max(1,registered),'有效权重超过应到权重');
  if(!sum) return {mean:null,sd:null,lower:null,upper:null,weight:0,probability:null,unknown:1};
  const mean=total(samples.map(x=>x.weight*x.value))/sum;
  const dispersion=total(samples.map(x=>x.weight*(x.value-mean)**2))/sum;
  const exceed=total(samples.filter(x=>x.value>=threshold).map(x=>x.weight));
  return {mean,sd:Math.sqrt(dispersion),lower:quantile(samples,.05),upper:quantile(samples,.95),
    weight:sum/registered,probability:exceed/sum,unknown:Math.max(0,1-sum/registered)};
}

export function ensemble(task:Scenario,choices:Member[],threshold:number) {
  threshold=number(threshold,'预警阈值',0,1e12);
  const options={...task.options,gradient:false};
  const scores:Sample[][]=task.stations.map(()=>[]);
  const losses:Sample[]=[];
  const identity=[];
  const registered=total(choices.map(x=>x.weight));
  for(const item of choices) {
    const computed=forecast({...task,options,controls:item.controls});
    need(balance(computed).valid,'预报成员物质量不能核对 '+item.key);
    for(const [i,reading] of computed.match.readings.entries()) {
      if(reading.prediction!==null) scores[i].push({value:reading.prediction,weight:item.weight});
    }
    if(computed.match.scored) losses.push({value:computed.match.loss,weight:item.weight});
    identity.push({key:item.key,weight:item.weight,available:computed.match.readings.filter(r=>r.prediction!==null).length,
      escaped:total(computed.exterior),deposited:total(computed.deposited)});
  }
  return {threshold,members:identity,stations:task.stations.map((s,i)=>({
    key:s.key,...weighted(scores[i],registered,threshold),
  })),loss:weighted(losses,registered,0)};
}

export interface PairedStation {
  key:string; positive:number|null; negative:number|null; delta:number|null; exposed:number;
}

export function paired(task:Scenario,from:Member[],to:Member[],level:number) {
  const pairedByKey=new Map(to.map(x=>[x.key,x]));
  need(from.length===to.length&&from.every(x=>pairedByKey.get(x.key)?.weight===x.weight),
    '成对方案须共享成员及权重');
  const options={...task.options,gradient:false};
  const observations:{ old: Sample[]; next: Sample[]; change: Sample[] }[]=
    task.stations.map(()=>({old:[],next:[],change:[]}));
  const weight=total(from.map(x=>x.weight));
  for(const old of from) {
    const alternate=pairedByKey.get(old.key)!;
    const a=forecast({...task,options,controls:old.controls});
    const b=forecast({...task,options,controls:alternate.controls});
    for(let i=0;i<observations.length;i++) {
      const x=a.match.readings[i].prediction,y=b.match.readings[i].prediction;
      const q=observations[i];
      if(x!==null) q.old.push({value:x,weight:old.weight});
      if(y!==null) q.next.push({value:y,weight:old.weight});
      if(x!==null && y!==null) q.change.push({value:y-x,weight:old.weight});
    }
  }
  return observations.map((row,i)=>({
    key:task.stations[i].key,
    before:weighted(row.old,weight,level),
    after:weighted(row.next,weight,level),
    difference:weighted(row.change,weight,0),
  }));
}
