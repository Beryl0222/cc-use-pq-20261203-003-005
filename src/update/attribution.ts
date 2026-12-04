/**
 * 区分站点高灵敏值究竟落在“可改变的入流”还是“已固定的过去物质量”上。
 *
 * 对每个参与站点，用前向伴随取得其对初始场和各时间片入流的灵敏度，再按更新规程的
 * 可编辑清单分类：
 *   adjustable  —— 位于未发布且登记可改的（格，相态，时间片），可以由本次更新兑现；
 *   fixedPast   —— 已发布时段（step < publishStep）的入流，承诺保留原值；
 *   fixedOther  —— 未发布但不在可编辑清单（受上下界/配额外的管理约束）的入流；
 *   initial     —— 起始场，属于已经存在的物质，不能由入流更新改变。
 * 这样审核时可以直接看到一个站点的灵敏度是否有可操作的入口，而不是只看到一个大数字。
 */
import { need, total } from '../grid/mesh.js';
import { PHASES } from '../grid/transport.js';
import { forecast } from '../forecast/run.js';
import type { Scenario } from '../forecast/input.js';
import type { EditableEntry, UpdateRequest } from './request.js';

export type SensitivityClass='adjustable'|'fixedPast'|'fixedOther'|'initial';

export interface SensitivityPart {
  where:SensitivityClass;
  step:number|null;
  /** 该类别对站点预测的一阶贡献量：灵敏度 * 对应物质量。 */
  mass:number;
  /** 该类别灵敏度绝对值合计，用于判断“高灵敏值”落在哪。 */
  sensitivity:number;
  /** 占站点总灵敏度绝对量的份额。 */
  share:number;
}

export interface StationSensitivity {
  key:string;
  prediction:number;
  parts:Record<SensitivityClass,SensitivityPart>;
  /** 可操作入口数量；为 0 表示该站点只能由参数或已固定物质解释。 */
  adjustableEntries:number;
  /** 灵敏度最高的单个可编辑条目，便于审核定位。 */
  topAdjustable:{step:number;cell:number;phase:number;sensitivity:number}|null;
  topFixed:{where:SensitivityClass;step:number|null;sensitivity:number}|null;
}

export function sensitivityAudit(task:Scenario,request:UpdateRequest):StationSensitivity[] {
  const editable=new Map<string,EditableEntry>();
  for(const e of request.entries) editable.set(`${e.step}:${e.cell}:${e.phase}`,e);
  const targetKeys=new Set(request.stationKeys);
  const indices=task.stations
    .map((s,i)=>({s,i}))
    .filter(({s})=>targetKeys.has(s.key))
    .map(({i})=>i);
  // 预测值用一次廉价的非梯度前向；各站灵敏度分别由伴随取得。
  const run=forecast({...task,options:{...task.options,gradient:false}});
  return indices.map(stationIndex=>{
    const station=task.stations[stationIndex];
    const seed=new Float64Array(task.stations.length);
    seed[stationIndex]=1/station.sigma;
    const adjoint=forecast({...task,options:{...task.options,gradient:true}},
      {observations:seed}).gradients!;
    need(adjoint,'灵敏度归因需要反向执行');
    const make=():Record<SensitivityClass,SensitivityPart>=>({
      adjustable:{where:'adjustable',step:null,mass:0,sensitivity:0,share:0},
      fixedPast:{where:'fixedPast',step:null,mass:0,sensitivity:0,share:0},
      fixedOther:{where:'fixedOther',step:null,mass:0,sensitivity:0,share:0},
      initial:{where:'initial',step:null,mass:0,sensitivity:0,share:0},
    });
    const parts=make();
    // 起始场贡献。
    for(let k=0;k<adjoint.initial.length;k++) {
      parts.initial.sensitivity+=Math.abs(adjoint.initial[k]);
      parts.initial.mass+=adjoint.initial[k]*task.initial[k];
    }
    let topAdjustable:StationSensitivity['topAdjustable']=null;
    let topFixed:StationSensitivity['topFixed']=null;
    let adjustableCount=0;
    adjoint.steps.forEach((partial,t)=>{
      for(let k=0;k<partial.injection.length;k++) {
        const cell=Math.floor(k/PHASES);
        const phase=k%PHASES;
        const value=partial.injection[k];
        const amount=value*task.steps[t].injection[k];
        const key=`${t}:${cell}:${phase}`;
        let where:SensitivityClass;
        if(t<request.publishStep) where='fixedPast';
        else if(editable.has(key)) where='adjustable';
        else where='fixedOther';
        parts[where].sensitivity+=Math.abs(value);
        parts[where].mass+=amount;
        if(where==='adjustable') {
          adjustableCount++;
          if(!topAdjustable||Math.abs(value)>topAdjustable.sensitivity)
            topAdjustable={step:t,cell,phase,sensitivity:Math.abs(value)};
        } else if(!topFixed||Math.abs(value)>topFixed.sensitivity) {
          topFixed={where,step:t,sensitivity:Math.abs(value)};
        }
      }
    });
    const totalSensitivity=total(Object.values(parts).map(p=>p.sensitivity));
    for(const part of Object.values(parts))
      part.share=totalSensitivity>0?part.sensitivity/totalSensitivity:0;
    return {key:station.key,
      prediction:run.match.readings[stationIndex].prediction??0,
      parts,adjustableEntries:adjustableCount,topAdjustable,topFixed};
  });
}

/** 汇总一次更新规程里，各站点可操作灵敏度占比，供审核快速判断。 */
export function auditSummary(audit:StationSensitivity[]) {
  return audit.map(row=>{
    const adjustable=row.parts.adjustable.share;
    const fixed=row.parts.fixedPast.share+row.parts.fixedOther.share+row.parts.initial.share;
    return {key:row.key,adjustableShare:adjustable,fixedShare:fixed,
      lever:adjustable>=fixed?'editable-inflow':'fixed-material',
      adjustableEntries:row.adjustableEntries};
  });
}
