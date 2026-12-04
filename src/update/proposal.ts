/**
 * 更新提案的制品、审核接受与复算。
 *
 * 候选提案 winter-update 保存：
 *   - 原场景指纹与更新规程合同（发布窗、可编辑清单、额度、站点集、参数边界）；
 *   - 真实的入流绝对变更（不是只存增量），接受后可由原场与变更逐项复算；
 *   - 前向站点预测、留空/出界、守恒账与可行域违反量；
 *   - 灵敏度归因，标明高灵敏值对应可改入流还是已固定物质。
 *
 * 接受动作冻结一条不可变记录。之后另一站点补报时，新规程的合同指纹若与旧提案不同
 * （站点集、额度或窗口变化），旧提案被显式标记为失效；已接受的更新仍按原承诺保留，
 * 续报只能在其结果之上、用剩余额度求新的增量，不能回头修改已经确认的旧前件。
 */
import { need, object, total } from '../grid/mesh.js';
import { PHASES } from '../grid/transport.js';
import { document, type Scenario } from '../forecast/input.js';
import type { Controls } from '../physics/phase.js';
import { fingerprint, pack, parseFile, unpack, writeFile } from '../storage/files.js';
import { output, compareFields } from '../storage/runs.js';
import { balance } from '../forecast/quality.js';
import { forecast } from '../forecast/run.js';
import { readRequest, injectionGroups, type UpdateRequest } from './request.js';
import { solveUpdate, stationPredictions, type SolveOutcome } from './solver.js';
import { auditSummary, sensitivityAudit, type StationSensitivity } from './attribution.js';
import { maxViolation } from './projection.js';

/** 合同只取决于会改变结论的输入，用于检测“新站点材料让原建议失效”。 */
export function updateContract(task:Scenario,request:UpdateRequest) {
  const finite=(xs:number[])=>xs.map(v=>Number.isFinite(v)?v:null);
  return fingerprint({
    scenarioDigest:fingerprint(document(task)),
    publishStep:request.publishStep,
    controlStep:request.controlStep,
    entries:request.entries.map(e=>[e.step,e.cell,e.phase,e.low,e.high]),
    addQuota:request.addQuota,removeQuota:request.removeQuota,
    stepAdd:finite(request.stepAdd),stepRemove:finite(request.stepRemove),
    stations:[...request.stationKeys].sort(),
    controls:request.controlRules.map(r=>[r.name,r.low,r.high]),
    rules:request.rules,
  });
}

export interface InjectionChange {
  step:number; cell:number; phase:number;
  original:number; updated:number; delta:number;
}

export interface StationRow {
  key:string; observed:number; prediction:number|null; state:string;
  coverage:number; sigma:number; residual:number|null;
}

export interface UpdateProposal {
  kind:'winter-update';
  label:string;
  contract:string;
  status:'candidate'|'accepted'|'invalidated';
  publishStep:number;
  controlStep:number;
  controlNames:string[];
  baselineControls:Controls;
  updatedControls:Controls;
  changes:InjectionChange[];
  addUsed:number; removeUsed:number;
  addQuota:number; removeQuota:number;
  budgetRemaining:{add:number;remove:number};
  iterations:unknown[];
  solverStatus:string;
  feasible:boolean;
  violation:number;
  balanced:boolean;
  loss:{baseline:number;updated:number};
  stations:StationRow[];
  audit:StationSensitivity[];
  auditSummary:unknown[];
  forecast:unknown;
  /** 预算是否用满；用满且仍有残差时，说明部分偏差受预算限制尚无法核定。 */
  budgetSaturated:boolean;
  /** 更新后仍无法解释的站点标准化残差。 */
  unresolved:{key:string;residual:number}[];
  /** 审核口径的核定结论。 */
  assessment:string;
  /** 接受后登记的链头，续报时用于证明前件未被偷改。 */
  head:string|null;
  /** 被何合同标记失效（仅 invalidated）。 */
  invalidatedBy:string|null;
}

export function buildProposal(task:Scenario,rawRequest:unknown):{proposal:UpdateProposal;outcome:SolveOutcome} {
  const request=readRequest(rawRequest,task);
  const outcome=solveUpdate(task,request);
  const changes:InjectionChange[]=request.entries.map((e,i)=>({
    step:e.step,cell:e.cell,phase:e.phase,
    original:e.baseline,updated:e.baseline+outcome.delta[i],delta:outcome.delta[i],
  }));
  const rows=stationPredictions(outcome.scenario,outcome.stations).rows;
  const stations:StationRow[]=rows.map((row,k)=>{
    const view=outcome.stations[k];
    return {key:row.key,observed:view.observed,prediction:row.prediction,state:row.state,
      coverage:row.coverage,sigma:view.sigma,residual:row.residual};
  });
  const audit=sensitivityAudit(task,request);
  const run=forecast({...outcome.scenario,options:{...outcome.scenario.options,gradient:false}});
  const updatedControls:Controls={...task.controls};
  for(const name of outcome.controlNames)
    updatedControls[name as keyof Controls]=outcome.control[outcome.controlNames.indexOf(name)];
  const budgetRemaining={
    add:Math.max(0,request.addQuota-outcome.addUsed),
    remove:Math.max(0,request.removeQuota-outcome.removeUsed)};
  const residualKeys=outcome.unresolved.map(r=>r.key);
  const assessment=!outcome.feasible?'可行域被违反，候选不可接受':
    !outcome.balanced?'水量守恒核对失败，候选不可接受':
    outcome.unresolved.length===0?'全部参与站点的偏差已在预算与边界内核定':
    outcome.budgetSaturated?
      `新增/减少额度已用满，站点 ${residualKeys.join('、')} 的剩余偏差受预算限制尚无法核定`:
      `站点 ${residualKeys.join('、')} 仍有残差，但预算未饱和，可能受可编辑清单或参数边界限制`;
  const proposal:UpdateProposal={
    kind:'winter-update',label:request.label,contract:updateContract(task,request),
    status:'candidate',publishStep:request.publishStep,controlStep:request.controlStep,
    controlNames:outcome.controlNames,baselineControls:{...task.controls},updatedControls,
    changes,addUsed:outcome.addUsed,removeUsed:outcome.removeUsed,
    addQuota:request.addQuota,removeQuota:request.removeQuota,
    budgetRemaining,iterations:outcome.iterations,solverStatus:outcome.status,
    feasible:outcome.feasible,violation:outcome.violation,balanced:outcome.balanced,
    loss:{baseline:outcome.baselineLoss,updated:outcome.loss},
    stations,audit,auditSummary:auditSummary(audit),
    forecast:output(run),budgetSaturated:outcome.budgetSaturated,
    unresolved:outcome.unresolved,assessment,
    head:null,invalidatedBy:null,
  };
  return {proposal,outcome};
}

/** 从原场景和提案里的真实变更重建更新后场景（接受与复算共用同一份逻辑）。 */
export function scenarioFromProposal(task:Scenario,proposal:UpdateProposal):Scenario {
  const injections=task.steps.map(s=>s.injection.slice());
  const touched=new Set<string>();
  for(const c of proposal.changes) {
    const key=`${c.step}:${c.cell}:${c.phase}`;
    need(!touched.has(key),'提案存在重复变更条目 '+key);
    touched.add(key);
    const index=c.cell*PHASES+c.phase;
    need(Math.abs(task.steps[c.step].injection[index]-c.original)<=
      1e-9*Math.max(1,Math.abs(c.original)),'变更条目的原值与场景不符，前件已改变');
    injections[c.step][index]=c.updated;
  }
  const steps=task.steps.map((s,t)=>({...s,injection:injections[t]}));
  // controlStep===steps 表示全程不改参数，不写日程。
  const controlSchedule=proposal.controlStep>=task.steps.length?
    undefined:[{step:proposal.controlStep,controls:{...proposal.updatedControls}}];
  return {...task,steps,controlSchedule};
}

/**
 * 复算专用的宽容重建：当前入流等于 original 或 updated 都接受，统一写回 updated。
 * 这样同一份接受记录既能从原始场景复算，也能在已经应用过它的续报场景上复算；
 * 任何第三种取值都意味着前件被偷改，仍然拒绝。
 */
function scenarioFromProposalLenient(task:Scenario,proposal:UpdateProposal):Scenario {
  const injections=task.steps.map(s=>s.injection.slice());
  const touched=new Set<string>();
  for(const c of proposal.changes) {
    const key=`${c.step}:${c.cell}:${c.phase}`;
    need(!touched.has(key),'提案存在重复变更条目 '+key);
    touched.add(key);
    const index=c.cell*PHASES+c.phase;
    const current=task.steps[c.step].injection[index];
    const scale=1e-9*Math.max(1,Math.abs(c.original),Math.abs(c.updated),Math.abs(current));
    const matchesOriginal=Math.abs(current-c.original)<=scale;
    const matchesUpdated=Math.abs(current-c.updated)<=scale;
    need(matchesOriginal||matchesUpdated,'变更条目的当前值既非原值也非已接受值，前件已改变');
    injections[c.step][index]=c.updated;
  }
  const steps=task.steps.map((s,t)=>({...s,injection:injections[t]}));
  const controlSchedule=proposal.controlStep>=task.steps.length?
    undefined:[{step:proposal.controlStep,controls:{...proposal.updatedControls}}];
  return {...task,steps,controlSchedule};
}

/** 用提案保存的额度与每步上限重建可行域，复核接受后的增量仍在界内且不超预算。 */
function verifyConstraints(task:Scenario,request:UpdateRequest,proposal:UpdateProposal) {
  const groups=injectionGroups(request,task.steps.length);
  const delta=Float64Array.from(proposal.changes,c=>c.delta);
  const violation=maxViolation(delta,groups);
  need(violation<=1e-8,`接受前额度核对失败，违反量 ${violation}`);
  need(proposal.addUsed<=proposal.addQuota+1e-9
    &&proposal.removeUsed<=proposal.removeQuota+1e-9,'合计额度被突破');
}

/** 接受候选：复核守恒、可行域与额度后冻结为 accepted，并计算链头。 */
export function acceptProposal(task:Scenario,rawRequest:unknown,proposal:UpdateProposal):UpdateProposal {
  const request=readRequest(rawRequest,task);
  need(proposal.status==='candidate','只有候选提案可以接受');
  need(updateContract(task,request)===proposal.contract,'规程合同与提案不一致，不能接受');
  need(proposal.feasible,`提案仍违反可行域，违反量 ${proposal.violation}`);
  const rebuilt=scenarioFromProposal(task,proposal);
  const run=forecast({...rebuilt,options:{...rebuilt.options,gradient:false}});
  need(balance(run).valid,'接受前守恒核对失败');
  verifyConstraints(task,request,proposal);
  return {...proposal,status:'accepted',
    head:fingerprint({contract:proposal.contract,
      changes:proposal.changes.map(c=>[c.step,c.cell,c.phase,c.updated]),
      controls:proposal.updatedControls})};
}

export interface RecomputeStation {key:string;prediction:number|null;state:string;coverage:number}
export interface RecomputeReport {
  consistent:boolean;
  status:'verified'|'unable';
  reason?:string;
  pending?:string[];
  differences:string[];
  balanced:boolean;
  stations:RecomputeStation[];
  outside:string[];
  blanks:string[];
  summary?:{remaining:number;deposited:number;escaped:number;loss:number};
}

/**
 * 独立复算：从场景与提案的真实变更重新预报，逐字段比较并核对留空、出界与守恒。
 * 传入既可以是原始场景，也可以是已应用本提案变更的场景（续报链路）；两种前件都会
 * 被显式核对，发现当前值既非原值也非已接受值即拒绝。预算不足时返回 unable 段，
 * 说明哪部分尚无法核定，而不是给出半份结论。
 */
export function recomputeProposal(task:Scenario,proposal:UpdateProposal):RecomputeReport {
  const rebuilt=scenarioFromProposalLenient(task,proposal);
  let run;
  try {
    run=forecast({...rebuilt,options:{...rebuilt.options,gradient:false}});
  } catch(error) {
    return {consistent:false,status:'unable',
      reason:error instanceof Error?error.message:String(error),
      pending:['forecast','stations','balance'],
      differences:[],balanced:false,stations:[],outside:[],blanks:[]};
  }
  const expected=proposal.forecast as ReturnType<typeof output>;
  const actual=output(run);
  // 预算/重叠数/执行次数与运行环境有关，不参与数值一致性比较；其余字段用固定容差比较，
  // 与既有 run 复算口径一致，避免求和顺序带来的浮点尾差被误判为差异。
  const skipped=new Set(['budget','overlaps','executions']);
  const differences=Object.keys(actual).filter(key=>
    !skipped.has(key)&&!compareFields(expected[key as keyof typeof expected],
      actual[key as keyof typeof actual]));
  const balanced=balance(run);
  const tracked=new Set(proposal.stations.map(s=>s.key));
  const stations=run.match.readings.filter(reading=>tracked.has(reading.key))
    .map(reading=>({key:reading.key,prediction:reading.prediction,state:reading.state,
      coverage:reading.coverage}));
  return {consistent:differences.length===0&&balanced.valid,status:'verified',
    differences,balanced:balanced.valid,stations,
    outside:stations.filter(s=>s.state==='outside').map(s=>s.key),
    blanks:stations.filter(s=>s.state==='unobserved').map(s=>s.key),
    summary:{remaining:total(run.field),deposited:total(run.deposited),
      escaped:total(run.exterior),loss:run.match.loss}};
}

export async function saveProposal(path:string,proposal:UpdateProposal) {
  await writeFile(path,pack('winter-update',proposal));
  return fingerprint(proposal);
}

export async function loadProposal(path:string):Promise<UpdateProposal> {
  return unpack(await parseFile(path),'winter-update').body as UpdateProposal;
}

/** 读取候选或已接受的更新提案，自动识别两种制品信封。 */
export async function loadAnyProposal(path:string):Promise<{proposal:UpdateProposal;envelope:string}> {
  const raw=await parseFile(path);
  const envelope=object(raw,['version','kind','body','digest']);
  need(envelope.kind==='winter-update'||envelope.kind==='winter-update-accept',
    '无法识别更新提案制品类型');
  const unpacked=unpack(raw,envelope.kind as 'winter-update');
  return {proposal:unpacked.body as UpdateProposal,envelope:envelope.kind as string};
}

export async function saveAcceptance(path:string,proposal:UpdateProposal) {
  await writeFile(path,pack('winter-update-accept',proposal));
  return fingerprint(proposal);
}

export async function loadAcceptance(path:string):Promise<UpdateProposal> {
  return unpack(await parseFile(path),'winter-update-accept').body as UpdateProposal;
}

/**
 * 续报前件核对：新规程合同与旧提案不同即显式失效；已接受的旧更新仍然保留，
 * 调用方必须在旧更新后的场景上叠加，而不是修改旧前件。
 */
export function checkContinuation(previous:UpdateProposal,nextContract:string) {
  if(previous.status==='invalidated')
    return {valid:false,changed:true,reason:'旧提案已被标记失效，不能作为续报前件'};
  const same=previous.contract===nextContract;
  return {valid:same,changed:!same,
    reason:same?null:'站点材料或更新窗口已改变，原建议不再有效，需另立新提案'};
}

/** 把候选/已接受提案标记为被新合同失效，保留原记录不改写其数值。 */
export function invalidate(previous:UpdateProposal,nextContract:string):UpdateProposal {
  need(previous.contract!==nextContract,'合同未变化，不能标记失效');
  return {...previous,status:'invalidated',invalidatedBy:nextContract};
}
