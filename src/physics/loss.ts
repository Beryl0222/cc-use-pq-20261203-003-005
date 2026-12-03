/** 区分沉积的降水和仍在移动的相态质量。 */
import { need } from '../grid/mesh.js';
import { PHASES } from '../grid/transport.js';

export interface Partition { airborne:Float64Array; deposited:Float64Array }
export interface PartitionAdjoint { airborne:Float64Array; deposited:Float64Array }

export class Settling {
  constructor(readonly intensity:Float64Array,readonly duration:number) {}

  forward(source:Float64Array):Partition {
    need(source.length===this.intensity.length&&source.length%PHASES===0,'沉积场形状错误');
    const airborne = new Float64Array(source.length);
    const deposited = new Float64Array(source.length);
    for(let i=0;i<source.length;i++) {
      deposited[i]=source[i]*-Math.expm1(-this.intensity[i]*this.duration);
      airborne[i]=source[i]-deposited[i];
    }
    return {airborne,deposited};
  }

  backward(source:Float64Array, input:PartitionAdjoint) {
    const airborne=input.airborne,deposited=input.deposited;
    need(airborne.length===source.length&&deposited.length===source.length,'沉积伴随形状错误');
    const mass=new Float64Array(source.length);
    const intensity=new Float64Array(source.length);
    for(let j=0;j<mass.length;j++) {
      const remaining=Math.exp(-this.intensity[j]*this.duration);
      mass[j]=remaining*airborne[j]-Math.expm1(-this.intensity[j]*this.duration)*deposited[j];
      intensity[j]=source[j]*remaining*this.duration*(deposited[j]-airborne[j]);
    }
    return {mass,intensity};
  }
}
