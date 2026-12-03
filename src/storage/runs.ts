/** 对齐已保存的输入和输出字段，允许从规程重新计算。 */
import {list, need, number, object, total} from '../grid/mesh.js';
import {document,scenario,type Scenario} from '../forecast/input.js';
import {balance} from '../forecast/quality.js';
import {forecast,type Forecast,type ObjectiveSeed} from '../forecast/run.js';
import {readSeed} from '../forecast/sensitivity.js';
import {canonical,fingerprint,pack,parseFile,unpack,writeFile} from './files.js';

function seedDocument(seed:ObjectiveSeed) {
  return Object.fromEntries(Object.entries(seed).map(([key,vec])=>[key,[...vec]]));
}

export function output(run:Forecast) {
  const {gradients}=run;
  return {
    field:[...run.field],deposited:[...run.deposited],exterior:[...run.exterior],ledger:run.ledger,
    match:run.match, balance:balance(run), budget:run.budget, overlaps:run.overlaps, executions:run.executions,
    derivatives:gradients?{
      initial:[...gradients.initial],controls:gradients.controls,
      steps:gradients.steps.map(s=>({injection:[...s.injection],fallout:[...s.fallout],
        surface:[...s.surface],aloft:[...s.aloft],humidity:[...s.humidity]})),
    }:null,
  };
}

export function brief(run:Forecast) {
  return {
    remaining:total(run.field),deposited:total(run.deposited),escaped:total(run.exterior),
    timeSteps:run.ledger.length,observations:run.match.readings.length,observed:run.match.scored,
    loss:run.match.loss,balanced:balance(run).valid,budget:run.budget,
  };
}

export function resultBundle(task:Scenario,run:Forecast,seed:ObjectiveSeed={}) {
  const input=document(task);
  return pack('winter-run',{input,inputDigest:fingerprint(input),seed:seedDocument(seed),output:output(run)});
}

export async function saveRun(path:string,task:Scenario,run:Forecast,seed:ObjectiveSeed={}) {
  const bundle=resultBundle(task,run,seed);
  await writeFile(path,bundle);
  return bundle.digest;
}

function checks(raw:unknown,task:Scenario) {
  const d=object(raw,['field','deposited','exterior','ledger','match','balance','budget','overlaps','executions','derivatives']);
  for(const [key,size] of [['field',task.initial.length],['deposited',task.initial.length],['exterior',3]] as const) {
    list(d[key],key,size,size,(v)=>number(v,key,0,1e16));
  }
  list(d.ledger,'守恒账',task.steps.length,task.steps.length,v=>object(v,
    ['step','before','injected','escaped','deposited','remaining','discrepancy','phaseEscape']));
  return d;
}

export async function readRun(path:string) {
  const found=unpack(await parseFile(path),'winter-run');
  const spec=object(found.body,['input','inputDigest','seed','output']);
  need(spec.inputDigest===fingerprint(spec.input),'输入说明及指纹不相符');
  const task=scenario(spec.input);
  const source=checks(spec.output,task);
  return {task,source,digest:found.digest,seed:readSeed(spec.seed,task)};
}

export function compareFields(expected:unknown,actual:unknown,depth=0):boolean {
  need(depth<30,'制品层级过深');
  if(expected===actual) return true;
  if(typeof expected==='number'&&typeof actual==='number') {
    return Math.abs(expected-actual)<=1e-11*Math.max(1,Math.abs(expected),Math.abs(actual));
  }
  if(Array.isArray(expected)&&Array.isArray(actual)) {
    return expected.length===actual.length&&expected.every((e,i)=>compareFields(e,actual[i],depth+1));
  }
  if(expected===null||actual===null||Array.isArray(expected)||Array.isArray(actual)
      ||typeof expected!=='object'||typeof actual!=='object') return false;
  const a=expected as Record<string,unknown>,b=actual as Record<string,unknown>;
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length&&keys.every(key=>Object.hasOwn(b,key)&&compareFields(a[key],b[key],depth+1));
}

export async function reproduce(path:string) {
  const {source,task,seed,digest}=await readRun(path);
  const fresh=forecast(task,seed), actual=output(fresh);
  const differences=Object.entries(actual).flatMap(([key,value])=>{
    const same=key==='budget'||key==='overlaps'||key==='executions'?
      canonical(source[key])===canonical(value):compareFields(source[key],value);
    return same?[]:[key];
  });
  return {digest,differences,consistent:differences.length===0,summary:brief(fresh)};
}
