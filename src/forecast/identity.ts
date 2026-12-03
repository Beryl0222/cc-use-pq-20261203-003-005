/** 在给定扰动与目标下核对转置一致性。 */
import {need, total} from '../grid/mesh.js';
import {forecast,type ObjectiveSeed} from './run.js';
import {tangent,type Direction} from '../physics/tangent.js';
import type {Scenario} from './input.js';

function product(a:Float64Array,b:Float64Array|undefined) {
  if(!b) return 0;
  need(a.length===b.length,'伴随核对形状不匹配');
  const products=a.map((value,i)=>value*b[i]);
  return total(products);
}

export function transposeIdentity(task:Scenario,item:Direction,target:ObjectiveSeed) {
  const left=tangent(task,item);
  const right=forecast({...task,options:{...task.options,gradient:true}},target).gradients!;
  const modeled=target.observations?0:left.loss;
  const measured=target.observations?total(left.stations.map((row,i)=>
    (row.change??0)*target.observations![i])):0;
  const output=modeled+measured+product(left.ending,target.ending)+product(left.exterior,target.exterior)
    +product(left.deposited,target.deposited);
  const parameters=item.controls??{};
  const contributions={
    state:product(right.initial,item.initial),
    thermal:(parameters.warm??0)*right.controls.warm+(parameters.freeze??0)*right.controls.freeze,
    humidity:(parameters.moisture??0)*right.controls.moisture,
    injection:0,fallout:0,surface:0,aloft:0,localMoisture:0,
  };
  for(const [index,field] of (item.steps??[]).entries()) {
    const grad=right.steps[index];
    contributions.injection+=product(grad.injection,field.injection);
    contributions.fallout+=product(grad.fallout,field.fallout);
    contributions.surface+=product(grad.surface,field.surface);
    contributions.aloft+=product(grad.aloft,field.aloft);
    contributions.localMoisture+=product(grad.humidity,field.humidity);
  }
  const input=total(Object.values(contributions));
  return {input,output,contributions,maxMassResidual:Math.max(...left.residual.map(Math.abs)),
    absoluteError:Math.abs(output-input),
    relativeError:Math.abs(output-input)/Math.max(1,Math.abs(input),Math.abs(output))};
}
