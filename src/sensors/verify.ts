/** 按观测口径给出不同时间和空间分组的误差分解。 */
import { area, list, need, number, object, rect, shared, text, total, type Rect } from '../grid/mesh.js';
import type { Match, Reading, Station } from './footprint.js';

export interface Band {key:string; min:number; max:number}
export interface Group {
  key:string; region:Rect; start:number; end:number; minimum:number;
}

export function readGroups(raw:unknown) {
  const seen = new Set();
  return list(raw,'核对区域',1,120, value=>{
    const row=object(value,['key','region','start','end','minimum']);
    const key=text(row.key,'区域编号');
    need(!seen.has(key),'区域编号重复');
    seen.add(key);
    const start=number(row.start,'起点',0,200),end=number(row.end,'终点',0,200);
    need(end>start,'核对范围为空');
    return {key,region:rect(row.region),start,end,
      minimum:number(row.minimum,'相交支持量',1e-8,1)};
  });
}

export function readBands(raw:unknown) {
  const bands=list(raw,'精度分组',1,80,v=>{
    const q=object(v,['key','min','max']);
    return {key:text(q.key,'预报值组'),min:number(q.min,'下限',0,1e12),
      max:number(q.max,'上限',0,1e12)};
  }).sort((a,b)=>a.min-b.min);
  const seen=new Set<string>();
  for(let i=0;i<bands.length;i++) {
    const v=bands[i];
    need(v.max>v.min && (i===0||v.min>=bands[i-1].max),'分组必须为不重叠半开区间');
    need(!seen.has(v.key),'分组编号重复');
    seen.add(v.key);
  }
  return bands;
}

function report(rows:{value:Reading;weight:number}[]) {
  const known=rows.filter(row=>row.value.state==='scored');
  const used=total(known.map(x=>x.weight));
  const signed=known.map(({value:v,weight:w})=>(v.prediction!-v.observed!)*w);
  const bias=used?total(signed)/used:null;
  const rmse=used?Math.sqrt(total(known.map(({value:v,weight:w})=>w*(v.prediction!-v.observed!)**2))/used):null;
  const distribution=known.map(({value:v,weight:w})=>[Math.abs(v.prediction!-v.observed!),w]);
  let median:null|number=null;
  let weight=0;
  for(const [x,w] of distribution.sort((a,b)=>a[0]-b[0])) {
    weight+=w;
    if(weight>=used/2){median=x;break;}
  }
  const signals={scored:0,unobserved:0,outside:0};
  for(const {value} of rows) signals[value.state]++;
  return {total:rows.length,weight:used,bias,rmse,median,states:signals,
    observedWeight:total(rows.map(x=>x.weight)),
    keys:rows.map(r=>r.value.key)};
}

export function byRegion(match:Match, stations:Station[], groups:Group[]) {
  need(match.readings.length===stations.length,'观测列表不匹配');
  return groups.map(region=>{
    const sample = match.readings.flatMap((value,i)=>{
      const question=stations[i];
      need(value.key===question.key,'观测顺序已改变');
      const time=Math.max(0,Math.min(question.end,region.end)-Math.max(question.start,region.start))
        /(question.end-question.start);
      const location=shared(question.region,region.region)/area(question.region);
      const weight=time*location;
      return weight>=region.minimum?[{value,weight}]:[];
    });
    return {key:region.key,...report(sample)};
  });
}

export function byValue(match:Match,bands:Band[]) {
  const rows=bands.map(b=>({
    key:b.key,min:b.min,max:b.max,...report(match.readings.flatMap(value=>{
      const checked=value.prediction;
      return checked!==null&&checked>=b.min&&checked<b.max?[{value,weight:1}]:[];
    })),
  }));
  const under=match.readings.filter(r=>r.prediction!==null&&!bands.some(b=>r.prediction!>=b.min&&r.prediction!<b.max));
  return {rows,unassigned:under.map(x=>x.key),unavailable:match.readings.filter(r=>r.prediction===null).map(r=>r.key)};
}

export function stationTargets(task:Station[],targets:unknown) {
  const raw=object(targets,[],task.map(x=>x.key));
  return task.map(row=>{
    if(!Object.hasOwn(raw,row.key)) return row;
    const value=raw[row.key]===null?null:number(raw[row.key],'站点更正',0,1e12);
    return {...row,value};
  });
}
