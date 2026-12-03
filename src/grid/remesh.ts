/** 改变输出分辨率时保留面积和出口口径。 */
import { area, Mesh, need, total } from './mesh.js';
import { PHASES, routing, still } from './transport.js';

export interface MapResult {
  masses:Float64Array;
  density:Float64Array;
  supported:Float64Array;
  escape:Float64Array;
  sourceTotal:number;
  destinationTotal:number;
}

export function remesh(from:Mesh,to:Mesh,input:Float64Array,maxEdges=2_000_000):MapResult {
  const route=routing(from,to,still(from),maxEdges);
  const {mass,escape}=route.project(input);
  const density=new Float64Array(mass.length);
  const supported=route.inbound.map((measured,i)=>Math.min(1,measured/area(to.at(i))));
  for(let i=0;i<to.size;i++) {
    const cell=area(to.at(i));
    for(let j=0;j<PHASES;j++) density[i*PHASES+j]=mass[i*PHASES+j]/cell;
  }
  return {masses:mass,density,supported,escape,sourceTotal:total(input),destinationTotal:total(mass)};
}

export function split(base:Mesh,factor:number) {
  need(Number.isSafeInteger(factor)&&factor>=1&&factor<=12,'细分倍数无效');
  const subdivision=(values:readonly number[])=>{
    const list=[];
    for(let i=0;i<values.length-1;i++) {
      const step=(values[i+1]-values[i])/factor;
      for(let j=0;j<factor;j++) list.push(values[i]+j*step);
    }
    list.push(values[values.length-1]);
    return list;
  };
  return new Mesh(subdivision(base.x),subdivision(base.y));
}

export function footprintWeights(from:Mesh,to:Mesh,source:number) {
  const target=from.at(source);
  const total=area(target);
  const nested=[...to.overlap(target)].map(p=>({id:p.n,fraction:p.intersection/total}));
  need(nested.reduce((n,p)=>n+p.fraction,0)<=1+1e-9,'目标足迹超过源面积');
  return nested;
}
