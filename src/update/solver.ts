/**
 * 发布窗口更新算子的联合求解器。
 *
 * 所有参与站点在同一组共享入流增量与同一组候选两层温度参数上做一次约束最小二乘，
 * 而不是把每个站点各自拟合得到的局部修正相加。这样两个只能经由同一上游入流解释的
 * 站点会在联合雅可比里互相约束，额度也只在共享变量上分配一次。
 *
 * 入流侧用投影高斯-牛顿（投影到含预算的可行域），参数侧用带盒子约束的阻尼最小二乘，
 * 两侧块坐标交替，并用真实预报回算做 Armijo 接受，保证每轮被接受的点都不降低目标、
 * 不违反任何额度或上下界。
 */
import { need, total } from '../grid/mesh.js';
import { forecast } from '../forecast/run.js';
import type { Scenario } from '../forecast/input.js';
import { balance } from '../forecast/quality.js';
import { applyInjection, controlFrame, controlsFromFrame, injectionGroups,
  withControlSchedule, type EditableEntry, type UpdateRequest } from './request.js';
import { assertFeasible, maxViolation, projectFeasible } from './projection.js';

export interface StationView {
  index:number;
  key:string;
  sigma:number;
  observed:number;
}

export interface SolveOutcome {
  delta:Float64Array;
  control:number[];
  controlNames:string[];
  loss:number;
  baselineLoss:number;
  stations:StationView[];
  iterations:SolverIteration[];
  feasible:boolean;
  violation:number;
  status:'converged'|'round-limit'|'step-limited';
  addUsed:number;
  removeUsed:number;
  balanced:boolean;
  scenario:Scenario;
  /** 预算是否仍有剩余；用满则说明残差中尚有受预算限制无法核定的部分。 */
  budgetSaturated:boolean;
  /** 各站更新后仍无法解释的标准化残差，供审核判断哪部分尚未核定。 */
  unresolved:{key:string;residual:number}[];
}

export interface SolverIteration {
  round:number;
  loss:number;
  injectionNorm:number;
  controlNorm:number;
  violation:number;
  accepted:boolean;
}

export function selectStations(task:Scenario,request:UpdateRequest):StationView[] {
  return request.stationKeys.map(key=>{
    const index=task.stations.findIndex(s=>s.key===key);
    const station=task.stations[index];
    need(station.value!==null,`站点 ${key} 缺少读数`);
    return {index,key,sigma:station.sigma,observed:station.value!};
  });
}

/** 用真实预报回算指定站点的预测、留空与出界状态。 */
export function stationPredictions(task:Scenario,views:StationView[]) {
  const run=forecast({...task,options:{...task.options,gradient:false}});
  const rows=views.map(v=>{
    const reading=run.match.readings[v.index];
    return {key:v.key,prediction:reading.prediction,state:reading.state,
      coverage:reading.coverage,residual:reading.residual};
  });
  return {run,rows};
}

function scaledLoss(residuals:number[],ridge:number,controlDelta:number[],anchor:number[]) {
  const data=.5*total(residuals.map(r=>r*r));
  const reg=.5*ridge*total(controlDelta.map((v,i)=>{
    const scale=Math.max(1,Math.abs(anchor[i]));
    return (v*v)/(scale*scale);
  }));
  return data+reg;
}

/** 单点参数扰动的有限差分雅可行列（针对各站点标准化残差）。 */
function controlJacobian(task:Scenario,views:StationView[],names:string[],point:number[],
  epsilon:number,build:(p:number[])=>Scenario) {
  const base=stationPredictions(build(point),views).rows.map(r=>r.prediction??0);
  return names.map((_,j)=>{
    const forward=point.slice();
    const width=Math.max(epsilon,epsilon*Math.abs(point[j]));
    forward[j]+=width;
    const up=stationPredictions(build(forward),views).rows.map(r=>r.prediction??0);
    return views.map((v,k)=>(up[k]-base[k])/width/v.sigma);
  });
}

/** 逐可编辑入流条目的有限差分雅可行列。 */
function injectionJacobian(task:Scenario,views:StationView[],entries:EditableEntry[],
  delta:Float64Array,epsilon:number) {
  const base=stationPredictions(applyInjection(task,entries,delta),views)
    .rows.map(r=>r.prediction??0);
  return entries.map((e,j)=>{
    const trial=delta.slice();
    const width=Math.max(epsilon,epsilon*Math.max(1,e.baseline));
    trial[j]+=width;
    const up=stationPredictions(applyInjection(task,entries,trial),views)
      .rows.map(r=>r.prediction??0);
    return {column:views.map((v,k)=>(up[k]-base[k])/width/v.sigma),width};
  });
}

function residualVector(rows:{prediction:number|null}[],views:StationView[]) {
  return views.map((v,k)=>((rows[k].prediction??0)-v.observed)/v.sigma);
}

/** 带盒子约束的参数最小二乘步（活跃集二分投影 + 阻尼）。 */
function controlStep(jacobian:number[][],residuals:number[],point:number[],low:number[],
  high:number[],ridge:number,anchor:number[],damping:number) {
  const m=point.length;
  // 正则化的法方程 H p = -g。
  const H=Array.from({length:m},()=>new Array<number>(m).fill(0));
  const g=new Array<number>(m).fill(0);
  for(let a=0;a<m;a++) {
    for(let b=0;b<m;b++) for(let k=0;k<residuals.length;k++) H[a][b]+=jacobian[a][k]*jacobian[b][k];
    for(let k=0;k<residuals.length;k++) g[a]+=jacobian[a][k]*residuals[k];
    const scale=Math.max(1,Math.abs(anchor[a]))**2;
    H[a][a]+=ridge/scale+damping;
    g[a]+=ridge*(point[a]-anchor[a])/scale;
  }
  const direction=solveDense(H,g.map(v=>-v));
  // 投影到盒子，缩短到最大步长 5，保持边界。
  let candidate=point.map((v,j)=>Math.min(high[j],Math.max(low[j],v+direction[j])));
  const norm=Math.sqrt(total(candidate.map((v,j)=>(v-point[j])**2)));
  if(norm>5) candidate=point.map((v,j)=>Math.min(high[j],Math.max(low[j],v+5*direction[j]/norm)));
  return candidate;
}

function solveDense(H:number[][],rhs:number[]):number[] {
  const n=H.length;
  const A=H.map(row=>row.slice());
  const b=rhs.slice();
  for(let col=0;col<n;col++) {
    let pivot=col;
    for(let r=col+1;r<n;r++) if(Math.abs(A[r][col])>Math.abs(A[pivot][col])) pivot=r;
    need(Math.abs(A[pivot][col])>1e-14,'参数法方程奇异，信息秩不足');
    [A[col],A[pivot]]=[A[pivot],A[col]];
    [b[col],b[pivot]]=[b[pivot],b[col]];
    for(let r=0;r<n;r++) {
      if(r===col) continue;
      const factor=A[r][col]/A[col][col];
      for(let c=col;c<n;c++) A[r][c]-=factor*A[col][c];
      b[r]-=factor*b[col];
    }
  }
  return b.map((v,i)=>v/A[i][i]);
}

/** 投影高斯-牛顿的入流步：线性化后沿最速下降投影到可行域，带回退。 */
function injectionStep(task:Scenario,views:StationView[],entries:EditableEntry[],delta:Float64Array,
  groups:ReturnType<typeof injectionGroups>,epsilon:number,rules:UpdateRequest['rules'],
  currentLoss:number,controlTask:Scenario):{delta:Float64Array;accepted:boolean;loss:number} {
  const jac=injectionJacobian(controlTask,views,entries,delta,epsilon);
  const residuals=residualVector(stationPredictions(applyInjection(controlTask,entries,delta),views).rows,views);
  // 梯度 g = J^T r。
  const grad=new Array<number>(entries.length).fill(0);
  for(let j=0;j<entries.length;j++) for(let k=0;k<views.length;k++) grad[j]+=jac[j].column[k]*residuals[k];
  // 二次近似的对角预条件步长。
  const diag=jac.map(j=>Math.max(1e-12,total(j.column.map(v=>v*v))));
  const direction=grad.map((g,j)=>-g/diag[j]);
  let stepSize=1;
  for(let trial=0;trial<rules.lineTrials;trial++,stepSize*=.5) {
    const moved=delta.map((v,j)=>v+stepSize*direction[j]);
    const projected=projectFeasible(moved,groups);
    if(!projected.feasible) continue;
    const candidateTask=applyInjection(controlTask,entries,projected.value);
    const rows=stationPredictions(candidateTask,views).rows;
    const loss=scaledLoss(residualVector(rows,views),0,[],[]);
    if(loss<=currentLoss+1e-12) return {delta:projected.value,accepted:true,loss};
  }
  return {delta,accepted:false,loss:currentLoss};
}

export function solveUpdate(task:Scenario,request:UpdateRequest):SolveOutcome {
  const views=selectStations(task,request);
  const groups=injectionGroups(request,task.steps.length);
  assertFeasible(groups);
  const entries=request.entries;
  const frame=controlFrame(task,request);
  // 初始点必须落在规程边界内：基线在界外时先投影到最近的可行参数值。
  let controlPoint=frame.baseline.map((v,j)=>Math.min(frame.high[j],Math.max(frame.low[j],v)));
  let delta=new Float64Array(entries.length);
  const buildControl=(p:number[])=>withControlSchedule(task,request.controlStep,
    controlsFromFrame(task,frame.names,p));
  // 基线损失（零增量、基线参数）。
  const baselineTask=buildControl(frame.baseline);
  const baselineRows=stationPredictions(baselineTask,views).rows;
  let loss=scaledLoss(residualVector(baselineRows,views),request.rules.ridge,[],frame.baseline);
  const baselineLoss=loss;
  const iterations:SolverIteration[]=[];
  let status:SolveOutcome['status']='round-limit';
  for(let round=0;round<request.rules.rounds;round++) {
    const controlTask=buildControl(controlPoint);
    // —— 入流块：投影高斯-牛顿 ——
    const moved=injectionStep(task,views,entries,delta,groups,request.rules.epsilon,
      request.rules,loss,controlTask);
    delta=moved.delta;
    loss=moved.loss;
    // —— 参数块：阻尼最小二乘 + 盒子约束 + 回退 ——
    if(frame.names.length) {
      const jac=controlJacobian(controlTask,views,frame.names,controlPoint,
        request.rules.epsilon,buildControl);
      const rows=stationPredictions(applyInjection(controlTask,entries,delta),views).rows;
      const residuals=residualVector(rows,views);
      let damping=.01;
      let accepted=false;
      for(let trial=0;trial<request.rules.lineTrials;trial++,damping*=2) {
        const candidate=controlStep(jac,residuals,controlPoint,frame.low,frame.high,
          request.rules.ridge,frame.baseline,damping);
        const candidateTask=applyInjection(buildControl(candidate),entries,delta);
        const candidateRows=stationPredictions(candidateTask,views).rows;
        const candidateLoss=scaledLoss(residualVector(candidateRows,views),
          request.rules.ridge,candidate.map((v,j)=>v-frame.baseline[j]),frame.baseline);
        if(candidateLoss<=loss+1e-12) {
          controlPoint=candidate; loss=candidateLoss; accepted=true; break;
        }
      }
      const violation=maxViolation(delta,groups);
      iterations.push({round:round+1,loss,injectionNorm:Math.sqrt(total([...delta].map(v=>v*v))),
        controlNorm:Math.sqrt(total(controlPoint.map((v,j)=>(v-frame.baseline[j])**2))),
        violation,accepted:moved.accepted||accepted});
      if(!moved.accepted&&!accepted) {status='step-limited';break;}
      if(iterations.length>1&&Math.abs(iterations.at(-2)!.loss-loss)<=request.rules.tolerance) {
        status='converged';break;
      }
    } else {
      const violation=maxViolation(delta,groups);
      iterations.push({round:round+1,loss,injectionNorm:Math.sqrt(total([...delta].map(v=>v*v))),
        controlNorm:0,violation,accepted:moved.accepted});
      if(!moved.accepted) {status='step-limited';break;}
      if(iterations.length>1&&Math.abs(iterations.at(-2)!.loss-loss)<=request.rules.tolerance) {
        status='converged';break;
      }
    }
  }
  const finalTask=applyInjection(buildControl(controlPoint),entries,delta);
  const final=stationPredictions(finalTask,views);
  const balanced=balance(final.run).valid;
  const violation=maxViolation(delta,groups);
  let addUsed=0,removeUsed=0;
  for(const v of delta) {if(v>0)addUsed+=v;else if(v<0)removeUsed-=v;}
  // 配给水平的二分可能留下 1e-12 级尾差，钳回额度内以避免“剩余额度为负”的假象。
  addUsed=Math.min(addUsed,request.addQuota);
  removeUsed=Math.min(removeUsed,request.removeQuota);
  const tol=1e-9*Math.max(1,request.addQuota,request.removeQuota);
  const budgetSaturated=
    addUsed>=request.addQuota-tol||removeUsed>=request.removeQuota-tol;
  const unresolved=views.map((v,k)=>{
    const prediction=final.rows[k].prediction??0;
    return {key:v.key,residual:(prediction-v.observed)/v.sigma};
  }).filter(row=>Math.abs(row.residual)>1e-6);
  return {delta,control:controlPoint,controlNames:[...frame.names],loss,baselineLoss,
    stations:views,iterations,feasible:violation<=1e-8,violation,status,
    addUsed,removeUsed,balanced,scenario:finalTask,budgetSaturated,unresolved};
}
