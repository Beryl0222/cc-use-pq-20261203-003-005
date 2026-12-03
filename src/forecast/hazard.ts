/** 连通的落冰风险区及面积、质量和覆盖边界。 */
import {area, Mesh,need,number,total} from '../grid/mesh.js';
import {PHASES} from '../grid/transport.js';

export interface HazardRules {iceDensity:number;minimumSupport:number;minimumArea:number}
interface Region {cells:number[];area:number;iceMass:number;peak:number;entry:number;neighbourUnknown:number}
export function risk(mesh:Mesh,deposit:Float64Array,coverage:Float64Array,rules:HazardRules) {
  const threshold=number(rules.iceDensity,'落冰密度',0,1e8);
  const minSupport=number(rules.minimumSupport,'有效覆盖',1e-10,1);
  const minArea=number(rules.minimumArea,'风险区面积',0,1e16);
  need(coverage.length===mesh.size&&deposit.length===mesh.size*PHASES,'风险输入不在同一网格');
  const density=new Float64Array(mesh.size);
  const classOf=new Int8Array(mesh.size);
  for(let n=0;n<mesh.size;n++) {
    const a=area(mesh.at(n));
    need(coverage[n]>=0&&coverage[n]<=1,'风险输入覆盖无效');
    density[n]=coverage[n]?deposit[n*PHASES+2]/(a*coverage[n]):0;
    classOf[n]=coverage[n]<minSupport?-1:density[n]>=threshold?1:0;
  }
  const neighbours=(k:number)=>{
    const x=k%mesh.width,y=Math.floor(k/mesh.width);
    const values=[];
    if(x>0) values.push(k-1);
    if(x+1<mesh.width) values.push(k+1);
    if(y>0) values.push(k-mesh.width);
    if(y+1<mesh.height) values.push(k+mesh.width);
    return values;
  };
  const accepted:Region[]=[];
  const small:Region[]=[];
  const visited=new Uint8Array(mesh.size);
  for(let i=0;i<mesh.size;i++) {
    if(classOf[i]!==1||visited[i]) continue;
    const cells=[i];
    const uncertain=new Set<number>();
    let start=0;
    let peak=i;
    visited[i]=1;
    while(start<cells.length) {
      const cursor=cells[start++];
      if(density[cursor]>density[peak]||density[cursor]===density[peak]&&cursor<peak)peak=cursor;
      for(const adjacent of neighbours(cursor)) {
        if(classOf[adjacent]===-1) uncertain.add(adjacent);
        if(classOf[adjacent]===1&&!visited[adjacent]) {
          visited[adjacent]=1;
          cells.push(adjacent);
        }
      }
    }
    cells.sort((a,b)=>a-b);
    const extent=total(cells.map(k=>area(mesh.at(k))*coverage[k]));
    const mass=total(cells.map(k=>deposit[k*PHASES+2]));
    const shape={cells,area:extent,iceMass:mass,peak:density[peak],entry:peak,neighbourUnknown:uncertain.size};
    (extent>=minArea?accepted:small).push(shape);
  }
  return {accepted,small,unknown:[...classOf].flatMap((value,i)=>value===-1?[i]:[])};
}

export function relativeRisk(first:ReturnType<typeof risk>,second:ReturnType<typeof risk>) {
  const known=new Set(first.accepted.flatMap(value=>value.cells));
  const later=new Set(second.accepted.flatMap(value=>value.cells));
  const never=new Set(first.unknown), noLonger=new Set(second.unknown);
  return {
    persisted:[...later].filter(v=>known.has(v)),
    newlyConfirmed:[...later].filter(v=>!known.has(v)&&!never.has(v)),
    previouslyUnknown:[...later].filter(v=>never.has(v)),
    unconfirmed:[...known].filter(v=>noLonger.has(v)),
    released:[...known].filter(v=>!noLonger.has(v)&&!later.has(v)),
  };
}
