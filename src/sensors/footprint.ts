/** 站点足迹、时间窗及阶段观测的一致性。 */
import { area, integer, list, Mesh, need, number, object, rect, text, total, vector,
  type Rect } from '../grid/mesh.js';
import { CapacityError,PHASES } from '../grid/transport.js';

export interface Station {
  key:string; region:Rect; start:number; end:number; phases:Float64Array;
  value:number|null; sigma:number; minimum:number;
}
export interface Footprint {ids:Uint32Array; coefficients:Float64Array; coverage:number}
export interface Reading {
  key:string; start:number; end:number; coverage:number; prediction:number|null;
  observed:number|null; residual:number|null; state:'scored'|'unobserved'|'outside';
}
export interface Match {readings:Reading[]; loss:number; scored:number}

export function readStations(raw:unknown,steps:number):Station[] {
  const known=new Set<string>();
  return list(raw,'站点累计观测',0,3000,(one)=>{
    const d=object(one,['key','region','start','end','phases','value','sigma','minimum']);
    const key=text(d.key,'站点');
    need(!known.has(key),'站点观测编号重复 '+key);
    known.add(key);
    const start=integer(d.start,'积分起点',0,steps-1);
    const end=integer(d.end,'积分终点',start+1,steps);
    const phases=vector(d.phases,'相态灵敏度',PHASES,0,1);
    need(total(phases)>0,'站点至少须接收一个相态');
    return {key,start,end,phases,region:rect(d.region),value:d.value===null?null:number(d.value,'读数',0,1e12),
      sigma:number(d.sigma,'标准差',1e-6,1e12),minimum:number(d.minimum,'有效覆盖阈值',1e-10,1)};
  });
}

export function footprint(mesh:Mesh,region:Rect,maxTerms:number):Footprint {
  const indices=[];
  const weights=[];
  let seen=0;
  for(const {n,intersection} of mesh.overlap(region)) {
    if(indices.length>=maxTerms) throw new CapacityError('站点与网格相交项超出预算');
    indices.push(n);
    weights.push(intersection/area(mesh.at(n)));
    seen+=intersection;
  }
  const coverage=Math.min(1,seen/area(region));
  return {ids:Uint32Array.from(indices),coefficients:Float64Array.from(weights),coverage};
}

export class Observer {
  readonly maps:Footprint[];
  readonly byStep:number[][];
  readonly active:boolean[];
  readonly bytes:number;

  constructor(readonly mesh:Mesh,readonly stations:Station[],steps:number,maximumTerms:number) {
    let words=0;
    this.maps=stations.map(s=>{
      const f=footprint(mesh,s.region,maximumTerms-words);
      words+=f.ids.length;
      return f;
    });
    this.byStep=Array.from({length:steps},()=>[]);
    this.active=stations.map((s,i)=>this.maps[i].coverage>=s.minimum-1e-14);
    for(let i=0;i<stations.length;i++) {
      if(!this.active[i]) continue;
      const s=stations[i];
      for(let t=s.start;t<s.end;t++) this.byStep[t].push(i);
    }
    this.bytes=words*12 + this.byStep.reduce((acc,items)=>acc+8*items.length,0) + 96*stations.length;
  }

  record(step:number,field:Float64Array,running:Float64Array) {
    for(const i of this.byStep[step]) {
      const sample=this.stations[i];
      const row=this.maps[i];
      let estimate=0, comp=0;
      for(let j=0;j<row.ids.length;j++) {
        const offset=PHASES*row.ids[j];
        let local=0;
        for(let s=0;s<PHASES;s++) local+=field[offset+s]*sample.phases[s];
        const value=local*row.coefficients[j]-comp;
        const next=estimate+value;
        comp=(next-estimate)-value;
        estimate=next;
      }
      running[i]+=estimate;
    }
  }

  compare(running:Float64Array):Match {
    const readings:Reading[]=this.stations.map((s,i)=>{
      const supported=this.active[i];
      const prediction=supported?running[i]:null;
      const residual=prediction===null||s.value===null?null:(prediction-s.value)/s.sigma;
      return {key:s.key,start:s.start,end:s.end,coverage:this.maps[i].coverage,
        prediction,observed:s.value,residual,state:!supported?'outside':residual===null?'unobserved':'scored'};
    });
    const values=readings.flatMap(r=>r.residual===null?[]:[r.residual]);
    return {readings,loss:total(values.map(r=>r*r/2)),scored:values.length};
  }

  pullback(step:number,readings:Reading[], multipliers?:Float64Array) {
    need(!multipliers || multipliers.length===this.stations.length,'站点上游梯度形状不符');
    const out=new Float64Array(this.mesh.size*PHASES);
    for(const i of this.byStep[step]) {
      const residual=readings[i].residual;
      const s=this.stations[i],f=this.maps[i];
      if(!multipliers && residual===null) continue;
      const adjoint=multipliers?multipliers[i]:residual!/s.sigma;
      for(let j=0;j<f.ids.length;j++) {
        const k=PHASES*f.ids[j];
        const g=f.coefficients[j]*adjoint;
        for(let c=0;c<PHASES;c++) out[k+c]+=s.phases[c]*g;
      }
    }
    return out;
  }
}
