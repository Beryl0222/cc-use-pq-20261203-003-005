/** 区域内有独立来源时，按有效区域组织不同网格的起始水量。 */
import {area, flag, Mesh, need, object, text, vector} from './mesh.js';
import {PHASES, routing, still} from './transport.js';

export interface Layer {
  key:string;
  mesh:Mesh;
  mass:Float64Array;
  valid:boolean[];
  confidence:Float64Array;
}
export interface Mosaic {
  mass:Float64Array;
  coverage:Float64Array;
  contributors:string[][];
  omitted:Record<string,number>;
}

export function layer(raw:unknown) {
  const d=object(raw,['key','grid','mass','valid','confidence']);
  const grid=object(d.grid,['x','y']);
  const mesh=new Mesh(grid.x,grid.y);
  need(Array.isArray(d.valid)&&d.valid.length===mesh.size,'网格有效位形状不符');
  return {
    key:text(d.key,'来源'),
    mesh,
    mass:vector(d.mass,'观测量',mesh.size*PHASES,0,1e8),
    valid:d.valid.map(x=>flag(x,'是否有效')),
    confidence:vector(d.confidence,'融合权重',mesh.size,0,1),
  };
}

export function mergeLayers(target:Mesh,inputs:Layer[], maxEdges:number):Mosaic {
  need(inputs.length>0&&inputs.length<=30,'至少一份，至多三十份网格');
  need(new Set(inputs.map(x=>x.key)).size===inputs.length,'来源身份重复');
  const mass=new Float64Array(target.size*PHASES);
  const weight=new Float64Array(target.size);
  const coverage=new Float64Array(target.size);
  const contributors:string[][]=Array.from({length:target.size},()=>[]);
  const omitted:Record<string,number>=Object.create(null);
  for(const input of inputs) {
    const move=routing(input.mesh,target,still(input.mesh),maxEdges);
    const measured=new Float64Array(target.size);
    const evidence=new Float64Array(target.size);
    const weighted=new Float64Array(target.size*PHASES);
    omitted[input.key]=0;
    for(let n=0;n<input.mesh.size;n++) {
      if(!input.valid[n]||input.confidence[n]===0) {
        omitted[input.key]++;
        continue;
      }
      const a=area(input.mesh.at(n));
      const w=input.confidence[n];
      for(const {to,weight:part} of move.entries(n)) {
        measured[to]+=a*part;
        evidence[to]+=w*a*part;
        for(let phase=0;phase<PHASES;phase++) weighted[PHASES*to+phase]+=part*w*input.mass[PHASES*n+phase];
      }
    }
    for(let i=0;i<target.size;i++) if(evidence[i]>0) {
      const fraction=Math.min(1,measured[i]/area(target.at(i)));
      coverage[i]=Math.max(coverage[i],fraction);
      weight[i]+=evidence[i];
      contributors[i].push(input.key);
      for(let phase=0;phase<PHASES;phase++) mass[PHASES*i+phase]+=weighted[PHASES*i+phase];
    }
  }
  for(let i=0;i<target.size;i++) if(weight[i]>0) {
    // 将多来源按单位面积融合，再用单一来源能够保证的覆盖下限折算。
    // 避免用同一区域的多份观测凭空扩大面积。
    const extent=coverage[i]*area(target.at(i));
    for(let phase=0;phase<PHASES;phase++) mass[PHASES*i+phase]*=extent/weight[i];
  }
  return {mass,coverage,contributors,omitted};
}
