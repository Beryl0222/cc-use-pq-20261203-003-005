/** 持久化校准输入的身份和已接受的参数序列。 */
import {integer,list,need,number,object,text} from '../grid/mesh.js';
import {document,controls, type Scenario} from '../forecast/input.js';
import {fitControls,type FitRules,type Fit,type Iteration} from '../fit/calibrate.js';
import type {Controls} from '../physics/phase.js';
import {fingerprint,pack,parseFile,unpack,writeFile} from './files.js';

interface Stage {
  controls:Controls; loss:number; status:string; startIndex:number; steps:Iteration[];
  active:string[]; rank:number; errors:number[]|null;
}

export interface History {
  input:string; stages:Stage[]; head:string;
}

function contract(task:Scenario,rules:FitRules) {
  // 并行策略可以改变常驻数值量，但恢复必须沿用同一份登记输入。
  return fingerprint({scenario:document(task),rules});
}

function readStage(raw:unknown) {
  const r=object(raw,['controls','loss','status','startIndex','steps','active','rank','errors']);
  const startIndex=integer(r.startIndex,'起始轮次',0,6000);
  const steps=list(r.steps,'迭代记录',0,60,(s,i)=>{
    const step=object(s,['index','loss','score','size','trials','rank']);
    need(step.index===startIndex+i+1,'拟合步号不连续');
    return {index:startIndex+i+1,loss:number(step.loss,'目标',0,1e40),score:number(step.score,'观测损失',0,1e40),
      size:number(step.size,'步长',0,100),trials:integer(step.trials,'试步',1,24),rank:integer(step.rank,'秩',0,3)};
  });
  const rank=integer(r.rank,'信息秩',0,3);
  const errors=r.errors===null?null:list(r.errors,'误差',3,3,w=>number(w,'误差',0,1e40));
  need((rank===3)===(errors!==null),'信息秩与参数误差说明冲突');
  const status=text(r.status,'拟合阶段');
  need(['round-limit','converged','step-limited'].includes(status),'未知拟合结果');
  const active=list(r.active,'已使用站点',1,300,v=>text(v,'站点编号'));
  need(new Set(active).size===active.length,'已使用站点重复');
  const loss=number(r.loss,'拟合损失',0,1e40);
  need(steps.every((step,i)=>i===0||step.loss<=steps[i-1].loss)
     && (!steps.length||steps.at(-1)!.loss===loss),'步骤损失或最终损失无法核对');
  return {controls:controls(r.controls),loss,status,startIndex,steps,active,rank,errors};
}

function chain(input:string,stages:Stage[]) {
  let previous=input;
  let index=0;
  for(let i=0;i<stages.length;i++) {
    const value=stages[i];
    need(index===value.startIndex,'拟合轮累计序号不一致');
    index+=value.steps.length;
    if(i) {
      const prior=stages[i-1];
      need(value.loss<=prior.loss+1e-10 && value.active.join('|')===prior.active.join('|'),
        '续拟合的目标未保持同一口径');
    }
    previous=fingerprint({previous,value});
  }
  return {head:previous,index};
}

export async function resumeFrom(path:string,task:Scenario,rules:FitRules):Promise<History> {
  const item=object(unpack(await parseFile(path),'winter-fit').body,['input','stages','head']);
  const requested=contract(task,rules);
  need(item.input===requested,'恢复使用的标定合同已改变');
  const stages=list(item.stages,'拟合历史',1,100,readStage);
  const {head}=chain(requested,stages);
  need(head===item.head,'拟合历史不是同一条更新链');
  return {input:requested,head,stages};
}

function stage(result:Fit,startIndex:number):Stage {
  return {controls:result.controls,loss:result.loss,status:result.status,startIndex,
    steps:result.iterations,active:result.active,rank:result.informationRank,errors:result.errors};
}

export function continueFit(task:Scenario,rules:FitRules,previous?:History):History {
  const input=contract(task,rules);
  const past=previous?.stages??[];
  need(past.length<100,'轮次历史已满');
  const initial=chain(input,past);
  need(!previous||(previous.input===input&&previous.head===initial.head),'续跑前件失效');
  const next=fitControls(task,rules,past.at(-1)?.controls,initial.index);
  const stages=[...past,stage(next,initial.index)];
  return {input,stages,head:chain(input,stages).head};
}

export async function persistFit(path:string,history:History) {
  await writeFile(path,pack('winter-fit',history));
}
