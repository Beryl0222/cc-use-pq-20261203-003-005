/** 小规模约束最小二乘，反向核只负责求原始损失梯度。 */
import { need, total } from '../grid/mesh.js';

export type Triple = [number,number,number];
export type Rows = [Triple,Triple,Triple];
export const zero = ():Triple => [0,0,0];

export function dot(a:Triple,b:Triple) {
  return total(a.map((x,i)=>x*b[i]));
}

export function gram(a:Triple[]) {
  const out:Rows=[zero(),zero(),zero()];
  for(const v of a) {
    for(let i=0;i<3;i++) for(let j=0;j<3;j++) out[i][j]+=v[i]*v[j];
  }
  return out;
}

function factor(input:Rows,diagonal:number) {
  const out:Rows=[zero(),zero(),zero()];
  for(let i=0;i<3;i++) {
    for(let j=0;j<=i;j++) {
      let val=input[i][j]+(i===j?diagonal:0);
      for(let k=0;k<j;k++) val-=out[i][k]*out[j][k];
      if(i===j) {
        if(!Number.isFinite(val)||val<=0) return null;
        out[i][j]=Math.sqrt(val);
      } else {
        out[i][j]=val/out[j][j];
      }
    }
  }
  return out;
}

function substitute(lower:Rows,b:Triple) {
  const step=zero(),finish=zero();
  for(let i=0;i<3;i++) {
    let v=b[i];
    for(let j=0;j<i;j++) v-=lower[i][j]*step[j];
    step[i]=v/lower[i][i];
  }
  for(let i=2;i>=0;i--) {
    let v=step[i];
    for(let j=i+1;j<3;j++) v-=lower[j][i]*finish[j];
    finish[i]=v/lower[i][i];
  }
  return finish;
}

export function solve(rows:Rows, rhs:Triple, damping:number) {
  const lower=factor(rows,damping);
  need(lower,'控制场缺少可解的正定方向');
  return substitute(lower,rhs);
}

export function standardErrors(rows:Rows, ridge:number) {
  const lower=factor(rows,ridge);
  if(!lower) return null;
  return [0,1,2].map(index=>{
    const rhs=zero();
    rhs[index]=1;
    return Math.sqrt(Math.max(0,substitute(lower,rhs)[index]));
  });
}

export function rank(rows:Rows) {
  const work=rows.map(row=>[...row]);
  const scale=Math.max(...rows.flat().map(Math.abs));
  if(!scale) return 0;
  const epsilon=scale*1e-10;
  let accepted=0;
  for(let column=0;column<3;column++) {
    let pivot=accepted;
    for(let i=accepted+1;i<3;i++) {
      if(Math.abs(work[i][column])>Math.abs(work[pivot][column])) pivot=i;
    }
    if(Math.abs(work[pivot][column])<=epsilon) continue;
    [work[pivot],work[accepted]]=[work[accepted],work[pivot]];
    for(let i=accepted+1;i<3;i++) {
      const ratio=work[i][column]/work[accepted][column];
      for(let j=column;j<3;j++) work[i][j]-=ratio*work[accepted][j];
    }
    accepted++;
  }
  return accepted;
}
