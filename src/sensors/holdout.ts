/** 按测站重叠边界构造训练和独立核验的分割。 */
import {area,need,number,shared,total} from '../grid/mesh.js';
import { forecast } from '../forecast/run.js';
import type {Scenario} from '../forecast/input.js';
import { fitControls,type FitRules } from '../fit/calibrate.js';
import type {Station,Reading} from './footprint.js';

export interface HoldoutRules {spatial:number;temporal:number;maxGroups:number}
function closely(a:Station,b:Station,rules:HoldoutRules) {
  const space=shared(a.region,b.region)/Math.min(area(a.region),area(b.region));
  const intersect=Math.max(0,Math.min(a.end,b.end)-Math.max(a.start,b.start));
  const time=intersect/Math.min(a.end-a.start,b.end-b.start);
  return space>=rules.spatial&&time>=rules.temporal;
}

export function groups(stations:Station[],supplied:HoldoutRules) {
  const rules={spatial:number(supplied.spatial,'空间重叠',1e-9,1),
    temporal:number(supplied.temporal,'时间重叠',1e-9,1),maxGroups:supplied.maxGroups};
  need(Number.isInteger(rules.maxGroups)&&rules.maxGroups>=2&&rules.maxGroups<=50,
    '独立核验分组名额无效');
  const eligible=stations.flatMap((s,i)=>s.value!==null?[i]:[]);
  const root=new Int32Array(stations.length);
  root.forEach((_,i)=>{root[i]=i;});
  const find=(id:number)=>{
    let k=id;
    while(root[k]!==k) k=root[k];
    while(root[id]!==id) {
      const next=root[id];
      root[id]=k;id=next;
    }
    return k;
  };
  for(const [k,i] of eligible.entries()) {
    for(let j=0;j<k;j++) {
      const other=eligible[j];
      if(closely(stations[i],stations[other],rules)) root[find(i)]=find(other);
    }
  }
  const groups=new Map<number,number[]>();
  for(const i of eligible) {
    const id=find(i);
    const rows=groups.get(id)??[];
    rows.push(i);
    groups.set(id,rows);
  }
  need(groups.size>=2&&groups.size<=rules.maxGroups,'独立站点组不足或超过折数上限');
  return [...groups.values()];
}

function squared(line:Reading) {
  return line.residual===null?null:line.residual**2;
}

export function heldOut(task:Scenario,rules:FitRules,plan:HoldoutRules) {
  const partial=groups(task.stations,plan);
  const parts=[];
  let before=0,after=0,eligible=0;
  const rolling={...task.options,gradient:false};
  const baseline=forecast({...task,options:rolling});
  for(const held of partial) {
    const skip=new Set(held);
    const train={...task,stations:task.stations.map((station,i)=>skip.has(i)?{...station,value:null}:station)};
    const available=baseline.match.readings.some((value,i)=>!skip.has(i)&&value.state==='scored');
    const fitted=available?fitControls(train,rules):null;
    const afterRun=fitted?forecast({...task,options:rolling,controls:fitted.controls}):null;
    const diagnostics=held.map(i=>{
      const a=squared(baseline.match.readings[i]);
      const b=afterRun?squared(afterRun.match.readings[i]):null;
      if(a!==null&&b!==null) { before+=a;after+=b;eligible++; }
      return {key:task.stations[i].key,baseline:a,adjusted:b,
        change:a!==null&&b!==null?b-a:null};
    });
    parts.push({trained:fitted?.active??[],status:fitted?.status??'no-training-support',
      controls:fitted?.controls??null,checks:diagnostics});
  }
  return {eligible,expect:total(partial.map(p=>p.length)),baseRMSE:eligible?Math.sqrt(before/eligible):null,
    checkedRMSE:eligible?Math.sqrt(after/eligible):null,folds:parts};
}
