/** 以面积重叠建立守恒输运稀疏表及其转置。 */
import { area, Mesh, need, translate } from './mesh.js';

export const PHASES = 3;
export const names = ['rain', 'wetSnow', 'ice'] as const;
export type PhaseName = typeof names[number];

export class CapacityError extends Error {}

export interface Motion {
  dx: Float64Array;
  dy: Float64Array;
}

export interface Image {
  mass: Float64Array;
  escape: Float64Array;
}

export class Route {
  readonly inbound: Float64Array;
  readonly bytes: number;
  constructor(readonly from: Mesh, readonly to: Mesh, private readonly offsets: Uint32Array,
    private readonly columns: Uint32Array, private readonly weights: Float64Array,
    readonly exterior: Float64Array) {
    this.bytes = offsets.byteLength + columns.byteLength + weights.byteLength + exterior.byteLength + 8*to.size;
    this.inbound = new Float64Array(to.size);
    for (let src=0;src<from.size;src++) {
      const size=area(from.at(src));
      for(let i=offsets[src]; i<offsets[src+1]; i++) {
        this.inbound[columns[i]] += size*weights[i];
      }
    }
  }

  entries(src: number) {
    need(Number.isInteger(src) && src>=0 && src<this.from.size, '来源格超界');
    const rows = [];
    for(let i=this.offsets[src];i<this.offsets[src+1];i++) {
      rows.push({to:this.columns[i], weight:this.weights[i]});
    }
    return rows;
  }

  project(mass: Float64Array): Image {
    need(mass.length === PHASES*this.from.size, '输运输入形状不符');
    const result = new Float64Array(PHASES*this.to.size);
    const escape = new Float64Array(PHASES);
    for (let src=0;src<this.from.size;src++) {
      const start=src*PHASES;
      for (let i=this.offsets[src];i<this.offsets[src+1];i++) {
        const dst=this.columns[i]*PHASES;
        for (let phase=0;phase<PHASES;phase++) result[dst+phase] += this.weights[i]*mass[start+phase];
      }
      for (let phase=0;phase<PHASES;phase++) escape[phase] += this.exterior[src]*mass[start+phase];
    }
    return {mass:result,escape};
  }

  pullback(input: Float64Array, escaped: Float64Array) {
    need(input.length === PHASES*this.to.size && escaped.length===PHASES, '输运伴随形状不符');
    const result = new Float64Array(PHASES*this.from.size);
    for (let src=0;src<this.from.size;src++) {
      const start=src*PHASES;
      for(let phase=0;phase<PHASES;phase++) result[start+phase] = escaped[phase]*this.exterior[src];
      for (let i=this.offsets[src];i<this.offsets[src+1];i++) {
        const dst=this.columns[i]*PHASES;
        for (let phase=0;phase<PHASES;phase++) result[start+phase] += this.weights[i]*input[dst+phase];
      }
    }
    return result;
  }
}

type Entry = { n:number; weight:number };
function *weights(source: Mesh, destination: Mesh, movement: Motion, i: number): Generator<Entry> {
  const original = source.at(i);
  const moved = translate(original,movement.dx[i],movement.dy[i]);
  const denominator = area(moved);
  need(denominator > 0, '平移丢失坐标精度');
  for (const {n,intersection} of destination.overlap(moved)) yield {n,weight:intersection/denominator};
}

export function routing(source: Mesh, destination: Mesh, movement: Motion, maxEdges: number) {
  need(movement.dx.length===source.size && movement.dy.length===source.size, '位移场形状不符');
  need(Number.isSafeInteger(maxEdges) && maxEdges >= 0 && maxEdges <= 20_000_000, '边数额度无效');
  const offsets = new Uint32Array(source.size+1);
  for(let k=0;k<source.size;k++) {
    let count=0;
    for (const _ of weights(source,destination,movement,k)) count++;
    const end=offsets[k]+count;
    if (end>maxEdges) throw new CapacityError('输运重叠数超过预算，未分配权重表');
    offsets[k+1]=end;
  }
  const columns=new Uint32Array(offsets[source.size]);
  const coefficients=new Float64Array(columns.length);
  const exterior=new Float64Array(source.size);
  for(let k=0;k<source.size;k++) {
    let inside=0;
    let cursor=offsets[k];
    for (const item of weights(source,destination,movement,k)) {
      columns[cursor]=item.n;
      coefficients[cursor++]=item.weight;
      inside+=item.weight;
    }
    if(inside>1) {
      need(inside < 1+1e-9, '重叠面积超过单格面积');
      for(let i=offsets[k];i<cursor;i++) coefficients[i]/=inside;
    }
    exterior[k]=Math.max(0,1-inside);
  }
  return new Route(source,destination,offsets,columns,coefficients,exterior);
}

export function still(mesh:Mesh):Motion {
  return {dx:new Float64Array(mesh.size),dy:new Float64Array(mesh.size)};
}
