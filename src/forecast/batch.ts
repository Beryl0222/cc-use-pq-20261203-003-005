/** 多组预报顺序可回读，预留各自返回结果的数组容量。 */
import { integer,list,need,number,object,text,total } from '../grid/mesh.js';
import { CapacityError } from '../grid/transport.js';
import { scenario,type Scenario } from './input.js';
import { forecast,type Forecast } from './run.js';
import { balance } from './quality.js';

export interface Task {key:string;input:Scenario;priority:number}
export function tasks(raw:unknown):Task[] {
  const seen=new Set<string>();
  return list(raw,'批内预报',1,100,(v)=>{
    const item=object(v,['key','input'],['priority']);
    const key=text(item.key,'预报编号');
    need(!seen.has(key),'批内预报编号重复');
    seen.add(key);
    return {key,input:scenario(item.input),priority:integer(item.priority??0,'优先级',0,100)};
  });
}

export interface BatchRules {budget:number;onFailure:'stop'|'continue'; keep:'full'|'summary'}
export function batchRules(raw:unknown):BatchRules {
  const input=object(raw,[],['budget','onFailure','keep']);
  const onFailure=input.onFailure??'continue';
  const keep=input.keep??'summary';
  need(onFailure==='stop'||onFailure==='continue','未知失败处理办法');
  need(keep==='full'||keep==='summary','未知结果保留办法');
  return {budget:integer(input.budget??64*1024**2,'批数组预算',1024,2**31),onFailure,keep};
}

type Summary = {status:'computed';station:number;loss:number;net:number;balance:boolean;
  used:number;released:number;peak:number;reserved:number};
type NoResult = {status:'limited'|'stopped';error:string;reserved:number};
type Entry={key:string;result:Summary|NoResult;full:Forecast|null};

export function batch(items:Task[],rules:BatchRules):{entries:Entry[];order:string[];maximum:number;retained:number} {
  need(items.length>0&&items.length<=100&&new Set(items.map(x=>x.key)).size===items.length,'批内预报名额无效');
  const positions=items.map((item,i)=>({i,key:item.key,priority:item.priority}));
  positions.sort((a,b)=>b.priority-a.priority||a.i-b.i);
  const results:Entry[]=Array(items.length);
  let retained=0, maximum=0, stopped=false;
  for(const {i,key} of positions) {
    const item=items[i].input;
    if(stopped) {
      results[i]={key,result:{status:'stopped',error:'前一个优先任务超过预算',reserved:retained},full:null};
      continue;
    }
    const remaining=rules.budget-retained, selected=Math.min(item.options.memory,remaining);
    try {
      if(selected<1024)throw new CapacityError('批内可用数值数组不足');
      const out=forecast({...item,options:{...item.options,memory:selected}});
      const active=out.budget.peak;
      maximum=Math.max(maximum,retained+active);
      need(maximum<=rules.budget,'批内实际分配超过调度预算');
      const valid=balance(out);
      need(valid.valid,'单次预报守恒核对失败');
      const keep=rules.keep==='full'?out.budget.resident:192;
      need(active>=keep,'结果大于本次预留');
      results[i]={key,result:{status:'computed',station:out.match.scored,loss:out.match.loss,
        net:total(out.deposited),balance:valid.valid,used:keep,released:active-keep,
        peak:active,reserved:retained},full:rules.keep==='full'?out:null};
      retained+=keep;
    } catch(error) {
      if(!(error instanceof CapacityError))throw error;
      results[i]={key,result:{status:'limited',error:error.message,reserved:retained},full:null};
      stopped=rules.onFailure==='stop';
    }
  }
  return {entries:results,order:positions.map(p=>p.key),maximum,retained};
}

export function compareBatch(first:Entry[],second:Entry[]) {
  const byKey=new Map(second.map(row=>[row.key,row.result]));
  need(first.length===second.length&&first.every(row=>byKey.has(row.key)),'两份批结果不是同一预报集合');
  return first.map(({key,result:old})=>{
    const current=byKey.get(key)!;
    if(old.status!=='computed'||current.status!=='computed') {
      return {key,first:old.status,second:current.status,lossDelta:null,depositDelta:null};
    }
    return {key,first:old.status,second:current.status,lossDelta:current.loss-old.loss,depositDelta:current.net-old.net};
  });
}
