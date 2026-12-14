import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectWalk} from '../scripts/check-balance.mjs';
import {predictBalance} from '../web/dynamic-balance.js';

const base={center:[0,0,1],velocity:[0,0,0],feet:[{side:'R',xy:[0,0],min_z:0}]};
test('a blocked step only matters when balance is lost',()=>{
  assert.equal(predictBalance(base,{blocked:true}).phase,'stable');
  const walking={...base,velocity:[1,0,0]};
  assert.equal(predictBalance(walking).phase,'step');
  assert.equal(predictBalance(walking,{blocked:true}).phase,'blocked');
  assert.equal(predictBalance(walking,{delay:.6}).phase,'beyond_reach');
  assert.equal(predictBalance({...walking,feet:[]}).phase,'airborne');
  assert.throws(()=>predictBalance(base,{gravity:0}));
});
for(const model of ['male','female']) for(const gait of ['walk','run']){
 test(model+' '+gait+' measures both original soles independently of seek order',async()=>{
  const spec={preset:'studio',animation:{frames:97,fps:24},objects:[{id:model,kind:'actor',actor:{model,gait},location:[0,0,0],keyframes:[{frame:97,location:[gait==='walk'?4:8,0,0]}]}]};
  const read=await inspectWalk(spec,model);
  const frames=Array.from({length:97},(_,i)=>read(i+1));
  assert.ok(frames.some(f=>f.support.length>0));
  for(const f of frames.reverse()){
    assert.deepEqual(read(f.frame),f);
    if(gait==='walk') assert.ok(f.support.length>0);
    else assert.equal(f.virtual_lift_m,0);
    assert.ok(f.velocity[0]>0 && f.feet.every(p=>Number.isFinite(p.min_z)));
    if(f.phase==='step')assert.equal(read(f.frame,{blocked:true}).phase,'blocked');
  }
  console.log(model,gait,frames.reduce((a,f)=>{a[f.phase]=(a[f.phase]||0)+1;return a},{}));
  assert.throws(()=>read(98));
 });
}
