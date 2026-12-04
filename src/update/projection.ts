/**
 * 可改变入流的可行域投影与预算受限的约束投影工具。
 *
 * 决策变量是每个可编辑（格，相态，时间片）入流相对原场的增量 delta。
 * 可行域同时满足四类约束，任一类都不允许为降低拟合误差而违反：
 *   1. 逐元素上下界 low <= delta <= high（下界保证入流不出现负物质）；
 *   2. 每步新增合计：该步正部之和 <= stepAdd；
 *   3. 每步减少合计：该步负部绝对值之和 <= stepRemove；
 *   4. 全程正部/负部总额度 addQuota / removeQuota。
 *
 * 这些约束是分层嵌套的（元素 ⊆ 步 ⊆ 全局），因此可以构造一次性的最近欧氏投影，
 * 而不需要在多个重叠凸集之间反复迭代：
 *   先投影到盒子；再用水平线把每步正部/负部压到步级额度；最后若全局额度更紧，
 *   用各步当前量按比例反解一个统一的水平配给，把全局预算分摊到各步。
 * 全程只缩小 |delta|、不改变符号，因此零增量恒为可行点。
 */
import { need, total } from '../grid/mesh.js';

const MACHINE=1e-10;

/** 把向量投影到 {x: l<=x<=u, s<=sum(x)<=e}，下界 l 与上界 u 均为元素级。 */
export function cappedSimplex(x:Float64Array,l:Float64Array,u:Float64Array,s:number,e:number):Float64Array {
  need(l.length===x.length&&u.length===x.length,'投影形状不符');
  const sumNow=total(x);
  if(sumNow>=s-MACHINE&&sumNow<=e+MACHINE) return clamp(x,l,u);
  if(sumNow>e) return clampToSum(x,l,u,e);
  return clampToSum(x,l,u,s);
}

function clamp(x:Float64Array,l:Float64Array,u:Float64Array) {
  const out=new Float64Array(x.length);
  for(let i=0;i<x.length;i++) out[i]=Math.min(u[i],Math.max(l[i],x[i]));
  return out;
}

/** 投影到 l<=x<=u 且 sum(x)=target，二分查找拉格朗日乘子 tau。 */
function clampToSum(x:Float64Array,l:Float64Array,u:Float64Array,target:number):Float64Array {
  let lo=-1e12,hi=1e12;
  for(let k=0;k<80;k++) {
    const tau=(lo+hi)/2;
    let sum=0;
    for(let i=0;i<x.length;i++) sum+=Math.min(u[i],Math.max(l[i],x[i]-tau));
    if(sum>target) lo=tau; else hi=tau;
    if(Math.abs(sum-target)<=1e-12*Math.max(1,Math.abs(target))) break;
  }
  const tau=(lo+hi)/2;
  const out=new Float64Array(x.length);
  for(let i=0;i<x.length;i++) out[i]=Math.min(u[i],Math.max(l[i],x[i]-tau));
  return out;
}

export interface InjectionGroups {
  stepOf:Uint32Array;
  low:Float64Array;
  high:Float64Array;
  /** 每步新增额度（正部合计上限），Infinity 表示不限制。 */
  stepAdd:Float64Array;
  /** 每步减少额度（负部合计上限），Infinity 表示不限制。 */
  stepRemove:Float64Array;
  addQuota:number;
  removeQuota:number;
  stepCount:number;
}

export function groupRanges(stepOf:Uint32Array,stepCount:number):number[][] {
  const ranges:number[][]=Array.from({length:stepCount},()=>[]);
  for(let i=0;i<stepOf.length;i++) ranges[stepOf[i]].push(i);
  return ranges;
}

/** 核对显式登记的每步额度能在元素界内达成；零增量恒可行，全局额度只是总上限。 */
export function assertFeasible(g:InjectionGroups) {
  const ranges=groupRanges(g.stepOf,g.stepCount);
  for(let t=0;t<g.stepCount;t++) {
    const rows=ranges[t];
    if(!rows.length) {
      need(g.stepAdd[t]===0&&g.stepRemove[t]===0,`第 ${t} 步没有可编辑元素却登记了额度`);
      continue;
    }
    const maxUp=total(rows.map(i=>g.high[i]));
    const maxDown=total(rows.map(i=>-g.low[i]));
    if(Number.isFinite(g.stepAdd[t]))
      need(g.stepAdd[t]<=maxUp+1e-9,`第 ${t} 步新增额度超过可编辑入流的上界总和`);
    if(Number.isFinite(g.stepRemove[t]))
      need(g.stepRemove[t]<=maxDown+1e-9,`第 ${t} 步减少额度超过可编辑入流的可用总量`);
  }
  need(g.addQuota>=0&&g.removeQuota>=0,'全局额度不能为负');
}

/**
 * 水平线配给：给定输入 v（同号），求最大的逐元素结果，使每个元素
 * clip(v_i - tau) 后合计等于 target，clip 范围由 lower/upper 给出。
 * 返回 tau；target 为 0 时直接退化为全零。
 */
function waterLevel(values:number[],target:number,clip:(v:number,tau:number)=>number):number {
  if(target<=MACHINE) return 1e12;
  let lo=0,hi=Math.max(...values.map(v=>Math.abs(v)))+1;
  for(let k=0;k<80;k++) {
    const tau=(lo+hi)/2;
    let sum=0;
    for(const v of values) sum+=clip(v,tau);
    if(sum>target) lo=tau; else hi=tau;
    if(Math.abs(sum-target)<=1e-12*Math.max(1,target)) break;
  }
  return (lo+hi)/2;
}

/** 把一组正元素压到合计 cap（cap 可 Infinity），返回配给后的数组与所用水平。 */
function rationPositive(values:number[],cap:number):{out:number[];tau:number} {
  const mass=total(values);
  if(!Number.isFinite(cap)||mass<=cap+MACHINE) return {out:values.slice(),tau:0};
  const tau=waterLevel(values,cap,(v,t)=>Math.max(0,v-t));
  return {out:values.map(v=>Math.max(0,v-tau)),tau};
}

/** 把一组负元素的绝对值合计压到 cap，返回配给后的数组与所用水平。 */
function rationNegative(values:number[],cap:number):{out:number[];tau:number} {
  const mags=values.map(v=>-v);
  const mass=total(mags);
  if(!Number.isFinite(cap)||mass<=cap+MACHINE) return {out:values.slice(),tau:0};
  const tau=waterLevel(mags,cap,(m,t)=>Math.max(0,m-t));
  return {out:mags.map(m=>-Math.max(0,m-tau)),tau};
}

/**
 * 一次性投影到完整可行域。正部与负部分别处理（预算彼此独立、符号不变）。
 * 约束分层嵌套，故无需迭代即得最近欧氏投影。
 */
export function projectFeasible(start:Float64Array,g:InjectionGroups):
  {value:Float64Array;feasible:boolean;violation:number} {
  const ranges=groupRanges(g.stepOf,g.stepCount);
  // 1. 盒子投影。
  let x=clamp(start,g.low,g.high);
  // 2. 逐步行级配给（正部、负部各一次）。
  const stepPosTau=new Float64Array(g.stepCount);
  const stepNegTau=new Float64Array(g.stepCount);
  for(let t=0;t<g.stepCount;t++) {
    const rows=ranges[t];
    if(!rows.length) continue;
    const posIdx=rows.filter(i=>x[i]>0);
    const negIdx=rows.filter(i=>x[i]<0);
    if(posIdx.length) {
      const {out,tau}=rationPositive(posIdx.map(i=>x[i]),g.stepAdd[t]);
      stepPosTau[t]=tau; posIdx.forEach((i,k)=>{x[i]=out[k];});
    }
    if(negIdx.length) {
      const {out,tau}=rationNegative(negIdx.map(i=>x[i]),g.stepRemove[t]);
      stepNegTau[t]=tau; negIdx.forEach((i,k)=>{x[i]=out[k];});
    }
  }
  // 3. 全局新增额度：在步级配给之上再叠加一个统一水平，分摊到各步正部。
  x=applyGlobal(x,ranges,g,true);
  // 4. 全局减少额度同理。
  x=applyGlobal(x,ranges,g,false);
  const violation=maxViolation(x,g);
  return {value:x,feasible:violation<=1e-8*Math.max(1,normInf(x)),violation};
}

/**
 * 全局预算分摊。各步已经满足步级额度；若全局合计仍超预算，则对所有同号元素
 * 再求一个统一配给水平，使合计恰等于全局额度。该水平对每步一致，保证是
 * 对称的最近投影，而不是按步顺序贪心裁切。
 */
function applyGlobal(x:Float64Array,ranges:number[][],g:InjectionGroups,positive:boolean):Float64Array {
  const out=x.slice();
  const indices:number[]=[];
  const values:number[]=[];
  for(let t=0;t<g.stepCount;t++) {
    for(const i of ranges[t]) {
      if(positive?x[i]>0:x[i]<0) {indices.push(i);values.push(positive?x[i]:-x[i]);}
    }
  }
  if(!indices.length) return out;
  const quota=positive?g.addQuota:g.removeQuota;
  const mass=total(values);
  if(mass<=quota+MACHINE) return out;
  const tau=waterLevel(values,quota,(m,t)=>Math.max(0,m-t));
  indices.forEach((i,k)=>{out[i]=positive?Math.max(0,values[k]-tau):-Math.max(0,values[k]-tau);});
  return out;
}

function normInf(x:Float64Array) {
  let m=0;
  for(const v of x) m=Math.max(m,Math.abs(v));
  return m;
}

/** 报告当前点对全部约束的最大违反量（供审核与停止判据使用）。 */
export function maxViolation(x:Float64Array,g:InjectionGroups):number {
  let v=0;
  for(let i=0;i<x.length;i++) v=Math.max(v,g.low[i]-x[i],x[i]-g.high[i]);
  const addByStep=new Float64Array(g.stepCount);
  const delByStep=new Float64Array(g.stepCount);
  let addAll=0,delAll=0;
  for(let i=0;i<x.length;i++) {
    const t=g.stepOf[i];
    if(x[i]>0){addByStep[t]+=x[i];addAll+=x[i];}
    else if(x[i]<0){delByStep[t]-=x[i];delAll-=x[i];}
  }
  for(let t=0;t<g.stepCount;t++) {
    if(Number.isFinite(g.stepAdd[t])) v=Math.max(v,addByStep[t]-g.stepAdd[t]);
    if(Number.isFinite(g.stepRemove[t])) v=Math.max(v,delByStep[t]-g.stepRemove[t]);
  }
  v=Math.max(v,addAll-g.addQuota,delAll-g.removeQuota);
  return Math.max(0,v);
}
