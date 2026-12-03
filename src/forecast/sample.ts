/** 生成可复现的合成冷空气过程和离线站点读数。 */
import { integer } from '../grid/mesh.js';
import { scenario } from './input.js';
import { forecast } from './run.js';

export function synthetic(width=6,height=4,stepCount=10) {
  const nx=integer(width,'横向格数',3,30), ny=integer(height,'纵向格数',3,30);
  const n=nx*ny;
  const epochs=integer(stepCount,'时间步数',4,24);
  let seed=32729;
  const random=()=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return seed/4294967296;
  };
  const axes=(count:number)=> {
    const rows=[0];
    for(let i=0;i<count;i++) rows.push(rows[i]+1+.15*(i%3));
    return rows;
  };
  const grid={x:axes(nx),y:axes(ny)};
  const count=(callback:(x:number,y:number)=>number)=>Array.from({length:n},(_,i)=>callback(i%nx,Math.floor(i/nx)));
  const mass=count((x,y)=>10*Math.exp(-((x-2)**2+(y-1)**2)/5))
    .flatMap(x=>[x,.31*x,.12*x]);
  const steps=Array.from({length:epochs},(_,t)=>({
    dx:count((x,y)=>.24+.018*y-.025*x),
    dy:count((x,y)=>.16+.012*x-.018*y),
    surface:count((x,y)=>3.1-.31*x-.85*y-.08*t),
    aloft:count((x,y)=>.26*y-.34*x+.31*t-1.7),
    humidity:count((x,y)=>.4+.2*random()),
    duration:.45+.05*(t%3),
    fallout:count((x,y)=>.04+.02*(x+y)).flatMap(v=>[v,.76*v,1.21*v]),
    injection:count((x,y)=>x===0?.22*(y+1)/(1+t/3):.005).flatMap(v=>[v,.2*v,0]),
  }));
  const xmax=grid.x[nx],ymax=grid.y[ny];
  const stations=[
    {key:'坡西雨量',region:[.2,.2,2.1,2.2],phases:[1,0,0],start:0,end:epochs,sigma:.02,minimum:.8,value:0 as number|null},
    {key:'坡东冻雨',region:[xmax-2,ymax-2,xmax,ymax],phases:[0,0,1],start:2,end:epochs,sigma:.03,minimum:.8,value:0 as number|null},
    {key:'中段混合',region:[.55,.4,xmax-.3,ymax-.5],phases:[0,.8,.2],start:1,end:epochs-1,sigma:.055,minimum:.95,value:0 as number|null},
    {key:'上游校核',region:[1.1,1.4,xmax+.15,ymax],phases:[.2,.3,1],start:0,end:3,sigma:.015,minimum:.8,value:0 as number|null},
    {key:'待到读数',region:[0,0,1,1],phases:[0,1,0],start:0,end:3,sigma:1,minimum:.5,value:null},
    {key:'格网外',region:[xmax+.4,0,xmax+3,1],phases:[1,1,1],start:0,end:epochs,sigma:1,minimum:.4,value:10},
  ];
  const input={label:'合成过渡带',grid,mass,steps,stations,controls:{warm:0,freeze:0,moisture:0},
    options:{memory:12*1024*1024,gradient:false,strategy:'auto'}};
  const trueControls={warm:2.5,freeze:-1.4,moisture:.35};
  const solved=forecast(scenario({...input,controls:trueControls}));
  for(let i=0;i<4;i++) stations[i].value=solved.match.readings[i].prediction!;
  return {...input,options:{...input.options,gradient:true}};
}
