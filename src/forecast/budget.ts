/** 为一次前向及伴随执行选择预留范围。 */
import { CapacityError } from '../grid/transport.js';
import type { Options } from './input.js';

export interface Budget {
  strategy:'rolling'|'full'|'checkpoint'; limit:number; peak:number;
  resident:number; interval:number; retained:number; scratch:number;
  routeBudget:number; observer:number;
}

export function sections(length:number, size:number) {
  const result:{start:number;end:number}[]=[];
  for(let start=0;start<length;start+=size) result.push({start,end:Math.min(start+size,length)});
  return result;
}

export function layout(cells:number,steps:number,observer:number,options:Options): Budget {
  const field=cells*24;
  const halfField=cells*8;
  const visible=(2*field+steps*256+observer);
  const derivatives=options.gradient?field*(1+steps*3):0;
  const output=visible+derivatives;
  const common=output+(10*field+5*halfField)+4096;
  const fixed=(cells+1)*4+2*cells*8;
  const make=(strategy:Budget['strategy'],interval:number,retained:number,scratch:number)=> {
    const minimum=common+field*(retained+scratch)+fixed;
    return {strategy,limit:options.memory,peak:minimum,resident:output,interval,retained,scratch,
      routeBudget:options.memory-minimum,observer};
  };
  const rolling=make('rolling',0,0,0);
  if(!options.gradient) {
    if(rolling.routeBudget>=0) return rolling;
    throw new CapacityError('预算不足以保留数值场和站点输出');
  }
  const full=make('full',steps,steps,0);
  const mixed=Array.from({length:steps},(_,i)=> {
    const size=i+1;
    return make('checkpoint',size,Math.ceil(steps/size)-1,size);
  }).sort((a,b)=>a.peak-b.peak|| b.interval-a.interval)[0];
  if(options.strategy==='full') return full;
  if(options.strategy==='checkpoint') return mixed;
  return full.routeBudget>=mixed.routeBudget && full.routeBudget>=0?full:mixed;
}

export function fullBudget(cells:number,steps:number,observer:number,options:Options) {
  return layout(cells,steps,observer,{...options,strategy:'full'});
}
