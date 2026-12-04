/**
 * 更新规程的外部交换格式与场景构造。
 *
 * 规程只登记“哪些（格，相态，时间片）入流可以改、各自上下界、本次新增与减少的
 * 合计额度、哪些站点参与更新、哪些两层温度参数可以在哪个未发布步之后调整”。
 * 已发布时段（step < publishStep）的入流不出现在可编辑清单里，从而物理上无法被修改，
 * 已发布步的控制参数也由分时段日程锁定为基线值。
 */
import { integer,list,need,number,object,text,vector } from '../grid/mesh.js';
import { PHASES } from '../grid/transport.js';
import { readSchedule, type Scenario,
  type ControlSchedule } from '../forecast/input.js';
import type { Controls } from '../physics/phase.js';
import { Observer } from '../sensors/footprint.js';
import type { InjectionGroups } from './projection.js';

export interface EditableEntry {
  /** 时间步。 */
  step:number;
  /** 格号。 */
  cell:number;
  /** 相态号 0..PHASES-1。 */
  phase:number;
  /** 入流扁平索引 cell*PHASES+phase。 */
  index:number;
  low:number;
  high:number;
  /** 原始（已发布基线）入流量，固定不动，只用于复算与归因。 */
  baseline:number;
}

export interface ControlRule {
  name:'warm'|'freeze'|'moisture';
  low:number;
  high:number;
}

export interface UpdateRules {
  rounds:number;
  epsilon:number;
  ridge:number;
  tolerance:number;
  lineTrials:number;
}

export interface UpdateRequest {
  publishStep:number;
  entries:EditableEntry[];
  addQuota:number;
  removeQuota:number;
  stepAdd:number[];
  stepRemove:number[];
  stationKeys:string[];
  controlRules:ControlRule[];
  controlStep:number;
  rules:UpdateRules;
  /** 可选：仅在这些步之后才允许控制生效之外的说明，保留给审核展示。 */
  label:string;
}

const controlNames=['warm','freeze','moisture'] as const;

export function readUpdateRules(raw:unknown):UpdateRules {
  const d=object(raw,[],['rounds','epsilon','ridge','tolerance','lineTrials']);
  return {
    rounds:integer(d.rounds??8,'外层轮数',1,40),
    epsilon:number(d.epsilon??1e-4,'差分扰动',1e-7,1e-2),
    ridge:number(d.ridge??1e-4,'参数正则',0,1e6),
    tolerance:number(d.tolerance??1e-7,'停止阈值',1e-12,1),
    lineTrials:integer(d.lineTrials??16,'回退试步',1,40),
  };
}

function readControlRules(raw:unknown):ControlRule[] {
  const rules=list(raw,'可调整参数',0,3,(one)=>{
    const d=object(one,['name'],['low','high']);
    const name=d.name as ControlRule['name'];
    need(controlNames.includes(name),'未知控制参数 '+String(d.name));
    const span={warm:30,freeze:30,moisture:15}[name];
    return {name,
      low:number(d.low??-span,'参数下界',-span,span),
      high:number(d.high??span,'参数上界',-span,span)};
  });
  need(new Set(rules.map(r=>r.name)).size===rules.length,'控制参数重复登记');
  for(const r of rules) need(r.low<=r.high,`参数 ${r.name} 上下界倒置`);
  return rules;
}

/**
 * 解析更新规程。entries 给出可编辑入流，每条形如 {step,cell,phase,low,high}，
 * 其中 low/high 是入流绝对值的允许区间（非负）；增量上下界由其与基线之差导出。
 */
export function readRequest(raw:unknown,task:Scenario):UpdateRequest {
  const d=object(raw,['publishStep','entries','addQuota','removeQuota','stations','controlStep'],
    ['stepAdd','stepRemove','controls','rules','label']);
  const steps=task.steps.length;
  const publishStep=integer(d.publishStep,'发布步',0,steps);
  const controlStep=integer(d.controlStep,'控制生效步',0,steps);
  need(controlStep>=publishStep,'控制参数不得在已发布时段生效');
  const seen=new Set<string>();
  const entries=list(d.entries,'可编辑入流',0,task.mesh.size*PHASES*steps,(one)=>{
    const e=object(one,['step','cell','phase'],['low','high']);
    const step=integer(e.step,'入流时间片',0,steps-1);
    const cell=integer(e.cell,'格号',0,task.mesh.size-1);
    const phase=integer(e.phase,'相态号',0,PHASES-1);
    const key=`${step}:${cell}:${phase}`;
    need(!seen.has(key),'可编辑入流条目重复 '+key);
    seen.add(key);
    need(step>=publishStep,`条目 ${key} 位于已发布时段，不能修改`);
    const index=cell*PHASES+phase;
    const baseline=task.steps[step].injection[index];
    const lowAbs=number(e.low??0,'入流下界',0,1e8);
    const highAbs=number(e.high??1e8,'入流上界',0,1e8);
    need(lowAbs<=highAbs,`条目 ${key} 上下界倒置`);
    return {step,cell,phase,index,low:lowAbs-baseline,high:highAbs-baseline,baseline};
  });
  const addQuota=number(d.addQuota,'新增总额度',0,1e12);
  const removeQuota=number(d.removeQuota,'减少总额度',0,1e12);
  const stepAdd=parseStepCaps(d.stepAdd,steps,'每步新增上限');
  const stepRemove=parseStepCaps(d.stepRemove,steps,'每步减少上限');
  const stationKeys=list(d.stations,'参与更新的站点',1,task.stations.length,(v)=>text(v,'站点编号'));
  const known=new Set(task.stations.map(s=>s.key));
  for(const key of stationKeys) need(known.has(key),'未知站点 '+key);
  need(new Set(stationKeys).size===stationKeys.length,'参与站点重复');
  // 只有真正有读数且网格支持的站点才能进入联合损失。
  const coverage=new Observer(task.mesh,task.stations,task.steps.length,
    Math.floor(task.options.memory/24));
  for(const key of stationKeys) {
    const i=task.stations.findIndex(s=>s.key===key);
    need(task.stations[i].value!==null,`站点 ${key} 暂无读数，不能参与更新`);
    need(coverage.active[i],`站点 ${key} 网格覆盖不足，不能参与更新`);
  }
  const controlRules=readControlRules(d.controls??[]);
  return {publishStep,entries,addQuota,removeQuota,stepAdd,stepRemove,stationKeys,
    controlRules,controlStep,rules:readUpdateRules(d.rules??{}),
    label:text(d.label??'更新规程','规程编号')};
}

function parseStepCaps(raw:unknown,steps:number,label:string):number[] {
  if(raw===undefined) return new Array(steps).fill(Infinity);
  const caps=vector(raw,label,steps,0,1e12);
  return [...caps];
}

/** 把可编辑条目组装成投影可行域，增量上下界已扣除基线。 */
export function injectionGroups(request:UpdateRequest,stepCount:number):InjectionGroups {
  const n=request.entries.length;
  const stepOf=new Uint32Array(n);
  const low=new Float64Array(n);
  const high=new Float64Array(n);
  // 未登记步没有可编辑元素，其额度保持零；Infinity 哨兵表示该步不设上限。
  const stepAdd=new Float64Array(stepCount);
  const stepRemove=new Float64Array(stepCount);
  for(const e of request.entries) {
    stepAdd[e.step]=request.stepAdd[e.step];
    stepRemove[e.step]=request.stepRemove[e.step];
  }
  request.entries.forEach((e,i)=>{
    stepOf[i]=e.step; low[i]=e.low; high[i]=e.high;
  });
  return {stepOf,low,high,stepAdd,stepRemove,
    addQuota:request.addQuota,removeQuota:request.removeQuota,stepCount};
}

/** 把入流增量应用到场景，返回新的 forcing 数组（原场景不被修改）。 */
export function applyInjection(task:Scenario,entries:EditableEntry[],delta:Float64Array):Scenario {
  const injections=task.steps.map(s=>s.injection.slice());
  entries.forEach((e,i)=>{
    injections[e.step][e.index]=e.baseline+delta[i];
  });
  const steps=task.steps.map((s,t)=>({...s,injection:injections[t]}));
  return {...task,steps};
}

/**
 * 构造带分时段控制日程的场景：controlStep 之前锁定基线 controls，
 * 自 controlStep 起采用候选参数。controlStep===steps 表示全程不启用（无日程），
 * 已发布步因此在物理上保持原承诺。
 */
export function withControlSchedule(task:Scenario,controlStep:number,candidate:Controls):Scenario {
  if(controlStep>=task.steps.length) return {...task,controlSchedule:undefined};
  const schedule:ControlSchedule=[{step:controlStep,controls:candidate}];
  readSchedule(schedule,task.steps.length);
  return {...task,controlSchedule:schedule};
}

/** 当前控制规则下的候选参数向量与基线、上下界。 */
export function controlFrame(task:Scenario,request:UpdateRequest) {
  const names=request.controlRules.map(r=>r.name);
  const baseline=names.map(n=>task.controls[n]);
  const low=request.controlRules.map(r=>r.low);
  const high=request.controlRules.map(r=>r.high);
  return {names,baseline,low,high};
}

/** 以场景基线控制为底，仅替换参与调整的参数；未列入的参数保持基线。 */
export function controlsFromFrame(task:Scenario,
  names:readonly ControlRule['name'][],point:number[]):Controls {
  const c:Controls={...task.controls};
  names.forEach((n,i)=>{c[n]=point[i];});
  return c;
}