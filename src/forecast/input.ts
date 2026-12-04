/** 预报运行和本地产物共有的外部输入。 */
import { Mesh, flag, integer, list, number, object, text, vector, need } from '../grid/mesh.js';
import { PHASES, type Motion } from '../grid/transport.js';
import { defaults, type Atmosphere, type Controls } from '../physics/phase.js';
import { readStations, type Station } from '../sensors/footprint.js';

export interface Forcing {
  motion:Motion;
  air:Atmosphere;
  fallout:Float64Array;
  injection:Float64Array;
}
export interface Options {
  memory:number;
  gradient:boolean;
  strategy:'auto'|'full'|'checkpoint';
}
export interface Scenario {
  label:string;
  mesh:Mesh;
  initial:Float64Array;
  steps:Forcing[];
  stations:Station[];
  controls:Controls;
  /** 可选的分时段控制日程；未列出的步沿用 controls 基线。用于已发布参数承诺。 */
  controlSchedule?:ControlSchedule;
  options:Options;
}
export interface SchedulePoint { step:number; controls:Controls }
export type ControlSchedule = SchedulePoint[];

const controlNames = ['warm','freeze','moisture'] as const;
export function controls(raw:unknown):Controls {
  const doc=object(raw,[],controlNames);
  const fallback=defaults();
  return {
    warm:number(doc.warm??fallback.warm,'暖层偏移',-30,30),
    freeze:number(doc.freeze??fallback.freeze,'地面偏移',-30,30),
    moisture:number(doc.moisture??fallback.moisture,'水汽偏移',-15,15),
  };
}

function parsingOptions(raw:unknown):Options {
  const d=object(raw,[],['memory','gradient','strategy']);
  const strategy=d.strategy??'auto';
  need(strategy==='auto'||strategy==='full'||strategy==='checkpoint','执行方式无效');
  return {
    memory:integer(d.memory??64*1024**2,'数组预算',1024,2**31),
    gradient:flag(d.gradient??false,'是否回传梯度'),
    strategy,
  };
}

function forcing(raw:unknown,m:Mesh):Forcing {
  const f=object(raw,['dx','dy','surface','aloft','humidity','duration','fallout','injection']);
  return {
    motion:{dx:vector(f.dx,'横向位移',m.size,-1e7,1e7),dy:vector(f.dy,'纵向位移',m.size,-1e7,1e7)},
    air:{
      surface:vector(f.surface,'地面温度',m.size,-80,70),
      aloft:vector(f.aloft,'暖层温度',m.size,-80,70),
      humidity:vector(f.humidity,'湿度归一量',m.size,0,1),
      duration:number(f.duration,'时间步长',1e-6,8),
    },
    fallout:vector(f.fallout,'沉积系数',m.size*PHASES,0,20),
    injection:vector(f.injection,'已知入流',m.size*PHASES,0,1e8),
  };
}

export function scenario(raw:unknown):Scenario {
  const d=object(raw,['label','grid','mass','steps','stations'],['controls','options','controlSchedule']);
  const geometry=object(d.grid,['x','y']);
  const mesh=new Mesh(geometry.x,geometry.y);
  const steps=list(d.steps,'天气步',1,200,(s)=>forcing(s,mesh));
  return {
    label:text(d.label,'运行编号'),mesh,initial:vector(d.mass,'起始量',mesh.size*PHASES,0,1e8),
    steps,stations:readStations(d.stations,steps.length),
    controls:controls(d.controls??{}),
    controlSchedule:d.controlSchedule===undefined?undefined:readSchedule(d.controlSchedule,steps.length),
    options:parsingOptions(d.options??{}),
  };
}

/** 每个日程点自其 step 起生效，直到下一个点之前；step 之前沿用基线 controls。 */
export function readSchedule(raw:unknown,steps:number):ControlSchedule {
  const points=list(raw,'控制日程',1,steps,(one)=>{
    const d=object(one,['step','controls']);
    // step===steps 是“全程不启用该日程”的哨兵，构造日程时会被跳过。
    return {step:integer(d.step,'日程步号',0,steps),controls:controls(d.controls)};
  });
  const seen=new Set<number>();
  for(const p of points) need(!seen.has(p.step),'控制日程步号重复');
  return points.filter(p=>p.step<steps).sort((a,b)=>a.step-b.step);
}

/** 取某一步实际生效的控制参数；无日程时返回基线。 */
export function controlsAt(task:Scenario,step:number):Controls {
  const schedule=task.controlSchedule;
  if(!schedule) return task.controls;
  let active=task.controls;
  for(const point of schedule) {
    if(point.step<=step) active=point.controls; else break;
  }
  return active;
}

export function document(s:Scenario) {
  const base:Record<string,unknown>={
    label:s.label,grid:s.mesh.document(),mass:[...s.initial],
    steps:s.steps.map(step=>({
      dx:[...step.motion.dx],dy:[...step.motion.dy],surface:[...step.air.surface],
      aloft:[...step.air.aloft],humidity:[...step.air.humidity],duration:step.air.duration,
      fallout:[...step.fallout],injection:[...step.injection],
    })),
    stations:s.stations.map(v=>({
      key:v.key,region:[v.region.x0,v.region.y0,v.region.x1,v.region.y1],start:v.start,end:v.end,
      phases:[...v.phases],value:v.value,sigma:v.sigma,minimum:v.minimum,
    })),
    controls:s.controls,options:s.options,
  };
  if(s.controlSchedule)
    base.controlSchedule=s.controlSchedule.map(p=>({step:p.step,controls:p.controls}));
  return base;
}
