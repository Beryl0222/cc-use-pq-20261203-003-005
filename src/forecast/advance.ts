/** 单步的入流、输运、相态转换及沉积账。 */
import { total } from '../grid/mesh.js';
import { Route } from '../grid/transport.js';
import { Conversion, type Controls } from '../physics/phase.js';
import { Settling } from '../physics/loss.js';
import type { Forcing } from './input.js';

export function sumInPlace(target:Float64Array,source:Float64Array) {
  for(let j=0;j<target.length;j++) target[j]+=source[j];
}

export interface LedgerRow {
  step:number; before:number; injected:number; escaped:number; deposited:number; remaining:number;
  discrepancy:number; phaseEscape:number[];
}
export interface Evaluation {
  airborne:Float64Array; deposited:Float64Array; converted:Float64Array;
  transported:Float64Array; ledger:LedgerRow;
}

export class Advance {
  readonly conversion:Conversion;
  readonly settling:Settling;
  constructor(readonly forcing:Forcing, controls:Controls) {
    this.conversion=new Conversion(forcing.air,controls);
    this.settling=new Settling(forcing.fallout,forcing.air.duration);
  }

  run(input:Float64Array,route:Route,step:number):Evaluation {
    const injected=input.slice();
    sumInPlace(injected,this.forcing.injection);
    const moved=route.project(injected);
    const converted=this.conversion.forward(moved.mass);
    const next=this.settling.forward(converted);
    const before=total(input), inputMass=total(this.forcing.injection), escape=total(moved.escape);
    const deposited=total(next.deposited), remaining=total(next.airborne);
    return {...next,converted,transported:moved.mass,
      ledger:{step,before,injected:inputMass,escaped:escape,deposited,remaining,
        discrepancy:before+inputMass-escape-deposited-remaining,phaseEscape:[...moved.escape]}};
  }

  backward(details:Evaluation,route:Route,state:Float64Array,deposit:Float64Array,escape:Float64Array) {
    const settled=this.settling.backward(details.converted,{airborne:state,deposited:deposit});
    const mixed=this.conversion.backward(details.transported,settled.mass);
    return {state:route.pullback(mixed.state,escape),fallout:settled.intensity,
      surface:mixed.air.surface,aloft:mixed.air.aloft,humidity:mixed.air.humidity};
  }
}
