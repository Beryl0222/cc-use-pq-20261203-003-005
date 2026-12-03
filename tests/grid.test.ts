import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Mesh,area,total,translate,shared} from '../src/grid/mesh.js';
import {routing,still,CapacityError} from '../src/grid/transport.js';
import {remesh,split} from '../src/grid/remesh.js';
import {layer,mergeLayers} from '../src/grid/mosaic.js';
import {risk,relativeRisk} from '../src/forecast/hazard.js';

import {close} from './support.js';

test('非等距坐标与半开边框支持边界，不重复计入切线',()=>{
  const m=new Mesh([-3,-2,.5,7],[0,2,2.5]);
  assert.equal(m.size,6);
  assert.deepEqual(m.at(4),{x0:-2,y0:2,x1:.5,y1:2.5});
  const hit=[...m.overlap({x0:-2,y0:.75,x1:.5,y1:2})];
  assert.deepEqual(hit,[{n:1,intersection:3.125}]);
  assert.deepEqual([...m.overlap({x0:7,y0:0,x1:8,y1:2})],[]);
  assert.deepEqual([...m.overlap({x0:-6,y0:2.5,x1:8,y1:4})],[]);
  assert.throws(()=>m.at(6),/索引/);
  assert.throws(()=>new Mesh([0,0],[0,1]),/递增/);
  assert.throws(()=>new Mesh([0,.000001],[0,1]),/递增/);
  assert.throws(()=>new Mesh([0,1],[0,Infinity]),/范围/);
});

test('稀疏面积输运等价于独立枚举，出界相态不被补回',()=>{
  const m=new Mesh([0,1,4,6],[0,2,5]);
  const shift={dx:Float64Array.of(.4,1.1,-2,1,7,-.8),dy:Float64Array.of(.9,1,-1,-.1,0,1.5)};
  const actual=routing(m,m,shift,120);
  const mass=Float64Array.from({length:m.size*3},(_,k)=>1+k/9);
  const out=actual.project(mass);
  const expected=new Float64Array(mass.length);
  const escape=new Float64Array(3);
  for(let idx=0;idx<m.size;idx++) {
    const src=translate(m.at(idx),shift.dx[idx],shift.dy[idx]);
    let inside=0;
    for(let j=0;j<m.size;j++) {
      const portion=shared(src,m.at(j))/area(src);
      inside+=portion;
      for(let q=0;q<3;q++)expected[j*3+q]+=portion*mass[idx*3+q];
    }
    for(let q=0;q<3;q++)escape[q]+=(1-inside)*mass[idx*3+q];
  }
  out.mass.forEach((value,k)=>close(value,expected[k]));
  out.escape.forEach((value,k)=>close(value,escape[k]));
  close(total(out.mass)+total(out.escape),total(mass));
  assert.equal(actual.exterior[4],1);
  assert.throws(()=>routing(m,m,shift,0),CapacityError);
});

test('转置把最近邻和跨界梯度映回不同尺寸的起始网格',()=>{
  const from=new Mesh([0,3,6],[0,1,3]),to=new Mesh([1,2,4],[0,2]);
  const map=routing(from,to,still(from),100);
  const input=Float64Array.from({length:12},(_,i)=>.75-i/10);
  const moved=map.project(input);
  const g=Float64Array.of(5,2,-3,1,2,4);
  const outer=Float64Array.of(-.1,3,1);
  const pull=map.pullback(g,outer);
  close(total(moved.mass.map((v,i)=>v*g[i]))+total(moved.escape.map((v,i)=>v*outer[i])),
    total(pull.map((v,i)=>v*input[i])));
  assert.equal(map.inbound.length,to.size);
  assert.throws(()=>map.project(new Float64Array(5)),/形状/);
  assert.throws(()=>map.pullback(g,new Float64Array(1)),/形状/);
});

test('细网的质量和密度分开，二次聚合复原同一范围',()=>{
  const mesh=new Mesh([0,1,4],[0,3]);
  const fine=split(mesh,3);
  const mass=Float64Array.of(3,6,9,18,9,27);
  const result=remesh(mesh,fine,mass);
  assert.equal(fine.size,18);
  result.supported.forEach(value=>close(value,1));
  close(result.sourceTotal,result.destinationTotal);
  assert.deepEqual([...result.escape],[0,0,0]);
  close(result.density[0],1);
  close(result.density[3*3],2);
  const rescaled=remesh(fine,mesh,result.masses);
  rescaled.masses.forEach((v,i)=>close(v,mass[i]));
  const outside=remesh(mesh,new Mesh([0,1],[0,3]),mass);
  assert.deepEqual([...outside.escape],[18,9,27]);
  assert.throws(()=>split(mesh,2.5),/倍数/);
});

test('融合同时保留缺测和保守覆盖，同样测区无重复质量',()=>{
  const mesh=new Mesh([0,2],[0,1]);
  const first=layer({key:'甲',grid:{x:[0,1,2],y:[0,1]},
    mass:[3,1,0,0,0,4],valid:[true,false],confidence:[1,1]});
  const second=layer({key:'乙',grid:{x:[0,1,2],y:[0,1]},
    mass:[7,0,2,2,0,1],valid:[true,false],confidence:[.5,1]});
  const out=mergeLayers(mesh,[first,second],20);
  close(out.coverage[0],.5);
  close(out.mass[0],13/3);
  close(out.mass[1],2/3);
  close(out.mass[2],2/3);
  assert.equal(out.omitted['甲'],1);
  assert.deepEqual(out.contributors,[['甲','乙']]);
  assert.throws(()=>mergeLayers(mesh,[first,first],20),/重复/);
});

test('落冰风险在缺测处停住，面积未达要求的区域仍可查',()=>{
  const mesh=new Mesh([0,1,3,4,5],[0,1,2]);
  const deposit=new Float64Array(mesh.size*3);
  [0,1,2,3,7].forEach(i=>{deposit[i*3+2]=4;});
  const rules={iceDensity:1,minimumSupport:.5,minimumArea:2};
  const coverage=Float64Array.of(1,0,1,1,1,1,1,1);
  const first=risk(mesh,deposit,coverage,rules);
  assert.deepEqual(first.accepted[0].cells,[2,3,7]);
  assert.equal(first.accepted[0].area,3);
  assert.equal(first.accepted[0].iceMass,12);
  assert.deepEqual(first.unknown,[1]);
  assert.deepEqual(first.small[0].cells,[0]);
  const fixed=risk(mesh,deposit,Float64Array.of(1,1,1,1,1,1,1,0),rules);
  const change=relativeRisk(first,fixed);
  assert.deepEqual(change.previouslyUnknown,[1]);
  assert.deepEqual(change.unconfirmed,[7]);
  assert.deepEqual(change.persisted,[2,3]);
});
