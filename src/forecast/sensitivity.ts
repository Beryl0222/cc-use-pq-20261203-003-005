/** 核查任意下游权重到初始场、入流和物理场的导数。 */
import { integer, need, number, object, vector } from '../grid/mesh.js';
import type {Scenario,Forcing} from './input.js';
import { forecast, type ObjectiveSeed } from './run.js';

const fieldNames=['injection','fallout','surface','aloft','humidity'] as const;
type Field=typeof fieldNames[number];
type Interest={index:number;field:Field|'initial';step:number};
type Changes={plus:Scenario;minus:Scenario;width:number};

export function readSeed(raw:unknown,task:Scenario):ObjectiveSeed {
  const d=object(raw,[],['ending','deposited','exterior','observations']);
  const out:ObjectiveSeed={};
  for(const [k,n] of [
    ['ending',task.initial.length],['deposited',task.initial.length],['exterior',3],
    ['observations',task.stations.length],
  ] as const) {
    if(Object.hasOwn(d,k)) out[k]=vector(d[k],k,n,-1e6,1e6);
  }
  return out;
}

export function position(raw:unknown,task:Scenario):Interest {
  const d=object(raw,['field','index'],['step']);
  const field=d.field as Interest['field'];
  need(field==='initial'||fieldNames.includes(field),'未知敏感度字段');
  const unscaled=field==='initial'||field==='injection'||field==='fallout';
  return {field,index:integer(d.index,'格点坐标',0,(unscaled?task.initial.length:task.mesh.size)-1),
    step:field==='initial'?0:integer(d.step,'步号',0,task.steps.length-1)};
}

function perturb(task:Scenario,interest:Interest,epsilon:number):Changes {
  const {step,field,index}=interest;
  const source=task.steps[step];
  const info={
    initial:{values:task.initial,minimum:0,maximum:1e8},
    injection:{values:source.injection,minimum:0,maximum:1e8},
    fallout:{values:source.fallout,minimum:0,maximum:20},
    surface:{values:source.air.surface,minimum:-80,maximum:70},
    aloft:{values:source.air.aloft,minimum:-80,maximum:70},
    humidity:{values:source.air.humidity,minimum:0,maximum:1},
  }[field];
  const vary=(v:number)=>{
    const out=info.values.slice();
    out[index]=v;
    const options={...task.options,gradient:false};
    if(field==='initial') return {...task,initial:out,options};
    const steps=[...task.steps];
    const forcing:Forcing=(field==='injection'||field==='fallout')?{...source,[field]:out}:
      {...source,air:{...source.air,[field]:out}};
    steps[step]=forcing;
    return {...task,steps,options};
  };
  const value=info.values[index];
  const a=Math.max(info.minimum,value-epsilon), b=Math.min(info.maximum,value+epsilon);
  need(b>a,'扰动没有落在字段允许区间');
  return {minus:vary(a),plus:vary(b),width:b-a};
}

function inner(a:Float64Array,b?:Float64Array) {
  if(!b)return 0;
  let sum=0;
  for(let i=0;i<a.length;i++)sum+=a[i]*b[i];
  return sum;
}

export function direction(task:Scenario,interest:Interest,epsilon:number,seed:ObjectiveSeed) {
  const h=number(epsilon,'扰动',1e-9,.02);
  const reference=forecast({...task,options:{...task.options,gradient:true}},seed);
  const gradient=reference.gradients!;
  const derivative=interest.field==='initial'?gradient.initial[interest.index]:
    gradient.steps[interest.step][interest.field][interest.index];
  const changes=perturb(task,interest,h);
  const compute=(test:Scenario)=>{
    const output=forecast(test);
    const obs=output.match.readings;
    const goal=seed.observations?obs.reduce((total,value,i)=>
      total+(value.prediction??0)*seed.observations![i],0):output.match.loss;
    return goal+inner(output.field,seed.ending)+inner(output.deposited,seed.deposited)+inner(output.exterior,seed.exterior);
  };
  const strong=compute(changes.plus),weak=compute(changes.minus);
  const numerical=(strong-weak)/changes.width;
  return {derivative,numerical,absoluteError:Math.abs(numerical-derivative),
    oneSided:Math.abs(changes.width-2*h)>5e-11,low:weak,high:strong};
}
