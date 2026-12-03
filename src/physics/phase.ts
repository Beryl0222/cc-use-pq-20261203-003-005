/** 由垂直分层条件决定降水相态的连续分配。 */
import { need } from '../grid/mesh.js';
import { PHASES } from '../grid/transport.js';

export interface Atmosphere {
  surface: Float64Array;
  aloft: Float64Array;
  humidity: Float64Array;
  duration: number;
}
export interface Controls {
  warm: number;
  freeze: number;
  moisture: number;
}
export function defaults():Controls { return {warm:0,freeze:0,moisture:0}; }

interface Probability {value:number; derivative:number}
function expit(x:number):Probability {
  const a=Math.exp(-Math.abs(x));
  const n=1+a;
  return {value:x>=0?1/n:a/n,derivative:a/(n*n)};
}

function release(x:number, time:number):Probability {
  const f=expit(x);
  return {value:-Math.expm1(-time*f.value),derivative:time*Math.exp(-time*f.value)*f.derivative};
}

interface Rates {rainCold:Probability; snowWarm:Probability; iceWarm:Probability; glaze:Probability}
function rates(air:Atmosphere,c:Controls,i:number):Rates {
  const warm=air.aloft[i]+c.warm;
  const cold=air.surface[i]+c.freeze;
  const damp=air.humidity[i]+c.moisture;
  const scale=air.duration;
  return {
    rainCold:release(-cold/1.2+.6*damp,scale),
    snowWarm:release(warm/1.8+.3*damp,scale),
    iceWarm:release(cold/1.1,scale),
    glaze:expit((warm+1)/1.4),
  };
}

export class Conversion {
  constructor(readonly conditions:Atmosphere,readonly controls:Controls) {
    const {surface,aloft,humidity,duration}=conditions;
    need(surface.length===aloft.length&&surface.length===humidity.length,'气象场形状不一致');
    need(Number.isFinite(duration)&&duration>0&&duration<=8,'步长须在 0 至 8 之间');
  }

  forward(input:Float64Array) {
    need(input.length===this.conditions.surface.length*PHASES,'转换输入形状不符');
    const output=new Float64Array(input.length);
    for(let i=0;i<this.conditions.surface.length;i++) {
      const {rainCold,snowWarm,iceWarm,glaze}=rates(this.conditions,this.controls,i);
      const k=PHASES*i;
      const liquid=input[k], snow=input[k+1], ice=input[k+2];
      const a=liquid*rainCold.value,b=snow*snowWarm.value,c=ice*iceWarm.value;
      output[k]=liquid-a+b+c;
      output[k+1]=snow-b+a*(1-glaze.value);
      output[k+2]=ice-c+a*glaze.value;
    }
    return output;
  }

  backward(input:Float64Array, outputAdjoint:Float64Array) {
    need(outputAdjoint.length===input.length&&input.length===PHASES*this.conditions.surface.length,
      '转换伴随形状不符');
    const state=new Float64Array(input.length);
    const air:Atmosphere = {duration:0,surface:new Float64Array(input.length/3),
      aloft:new Float64Array(input.length/3),humidity:new Float64Array(input.length/3)};
    for(let i=0;i<this.conditions.surface.length;i++) {
      const {rainCold,snowWarm,iceWarm,glaze}=rates(this.conditions,this.controls,i);
      const k=PHASES*i;
      const g=outputAdjoint[k],h=outputAdjoint[k+1],j=outputAdjoint[k+2];
      const moved=(1-glaze.value)*h+glaze.value*j-g;
      const a=input[k]*moved*rainCold.derivative;
      const b=input[k+1]*(g-h)*snowWarm.derivative;
      const c=input[k+2]*(g-j)*iceWarm.derivative;
      const d=input[k]*rainCold.value*(j-h)*glaze.derivative;
      state[k]=g+rainCold.value*moved;
      state[k+1]=h+snowWarm.value*(g-h);
      state[k+2]=j+iceWarm.value*(g-j);
      air.surface[i]=-a/1.2+c/1.1;
      air.aloft[i]=b/1.8+d/1.4;
      air.humidity[i]=.6*a+.3*b;
    }
    return {state,air};
  }
}
