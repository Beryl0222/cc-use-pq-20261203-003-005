/** 规范化及原子写入可以独立读取的本地制品。 */
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,open,rename,unlink} from 'node:fs/promises';
import {basename,dirname,join} from 'node:path';
import { InputError, need,object } from '../grid/mesh.js';

const LIMIT=64*1024*1024;

export function canonical(value:unknown): string {
  if(value===null) return 'null';
  if(typeof value==='number') {
    need(Number.isFinite(value),'制品不能包含无穷数或非数');
    return String(value);
  }
  if(typeof value==='boolean'||typeof value==='string') return JSON.stringify(value);
  if(Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
  need(typeof value==='object'&&value!==null,'制品有未声明值');
  const record=value as Record<string,unknown>;
  return '{'+Object.keys(record).sort().map(k=>JSON.stringify(k)+':'+canonical(record[k])).join(',')+'}';
}

export function digest(data:string|Uint8Array) {
  return createHash('sha256').update(data).digest('hex');
}

export function fingerprint(value:unknown) {
  return digest(canonical(value));
}

export async function parseFile(path:string):Promise<unknown> {
  const file=await open(path,'r');
  let data:Buffer;
  try {
    const stat=await file.stat();
    need(stat.isFile()&&stat.size<=LIMIT,'输入文件类型或大小无效');
    data=Buffer.allocUnsafe(stat.size+1);
    const count=await file.read(data,0,data.length,0);
    let used=count.bytesRead;
    while(used<data.length) {
      const step=await file.read(data,used,data.length-used,used);
      if(!step.bytesRead)break;
      used+=step.bytesRead;
    }
    need(used===stat.size,'输入文件在读取时变化');
    data=data.subarray(0,used);
  } finally {await file.close();}
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data)); }
  catch { throw new InputError('不能读取 UTF-8 JSON 文件'); }
}

export async function writeFile(path:string,value:unknown) {
  const data=canonical(value)+'\n';
  need(Buffer.byteLength(data)<=LIMIT,'输出超过制品大小上限');
  const dir=dirname(path);
  await mkdir(dir,{recursive:true});
  const tmp=join(dir,'.'+basename(path)+'.'+randomUUID()+'.tmp');
  const file=await open(tmp,'wx',0o600);
  try {
    try {
      await file.writeFile(data,'utf-8');
      await file.sync();
    } finally { await file.close(); }
    await rename(tmp,path);
  } finally {
    try { await unlink(tmp); }
    catch(e) { if(!e||typeof e!=='object'||!('code' in e)||e.code!=='ENOENT')throw e; }
  }
}

export function pack(kind:string,body:unknown) {
  const value={version:1,kind,body};
  return {...value,digest:fingerprint(value)};
}

export function unpack(raw:unknown,kind:string) {
  const envelope=object(raw,['version','kind','body','digest']);
  need(envelope.version===1&&envelope.kind===kind,'无法识别制品类型');
  const expected=pack(kind,envelope.body);
  need(expected.digest===envelope.digest,'制品与内容指纹不一致');
  return {body:envelope.body,digest:expected.digest};
}

export async function fileDigest(path:string) {
  return digest(await readFile(path));
}
