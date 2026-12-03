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
  options:Options;
}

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
  const d=object(raw,['label','grid','mass','steps','stations'],['controls','options']);
  const geometry=object(d.grid,['x','y']);
  const mesh=new Mesh(geometry.x,geometry.y);
  const steps=list(d.steps,'天气步',1,200,(s)=>forcing(s,mesh));
  return {
    label:text(d.label,'运行编号'),mesh,initial:vector(d.mass,'起始量',mesh.size*PHASES,0,1e8),
    steps,stations:readStations(d.stations,steps.length),
    controls:controls(d.controls??{}),options:parsingOptions(d.options??{}),
  };
}

export function document(s:Scenario) {
  return {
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
}
