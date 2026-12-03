import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const ctx=vm.createContext({document:{createElement:()=>({getContext:()=>null})}});
vm.runInContext(fs.readFileSync(new URL('../lasthavens-addon-manager/transport-probe.js',import.meta.url),'utf8'),ctx);
for(const cell of [2,3,4,5,6,7,8]) {
 const width=512, data=new Uint8Array(width*16*4);
 const bytes=[80,86,1,231,19,71];
 const sum=bytes.reduce((a,b)=>(a+b)%256,0);bytes.push(sum,255-sum);
 for(let i=0;i<64;i++) {
  const bit=(bytes[i>>3]>>(7-i%8))&1;
  for(let y=0;y<8;y++)for(let x=i*cell;x<(i+1)*cell;x++) {
   const at=(y*width+x)*4;data[at]=data[at+1]=data[at+2]=bit?255:0;data[at+3]=255;
  }
 }
 assert.equal(ctx.PvPMeterTransportProbe.decode(data,width,cell),231);
 const at=(3*width+Math.floor(.5*cell))*4;data[at]=data[at+1]=data[at+2]=120;
 assert.equal(ctx.PvPMeterTransportProbe.decode(data,width,cell),null);
}
console.log('Pixel probe: synthetic frames at 7 cell sizes decoded; corrupted cells rejected');
