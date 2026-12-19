// Split pre-fall momentum changes by actual floor impulse and kinematic support.
import {simulateLocomotion} from './locomotion.mjs';
import {centerOfMass} from './locomotion-body.mjs';
import {readFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
const {values}=parseArgs({options:{'absorption-ms':{type:'string',default:'0'}}});
const absorptionSeconds=Number(values['absorption-ms'])/1000;
if(!(absorptionSeconds>=0 && absorptionSeconds<=.2))throw Error('Use --absorption-ms 0..200');
for (const model of ['male','female']) for(const anchor of [false,true]){
  const spec=JSON.parse(readFileSync(new URL('../examples/corrida-dinamica.json',import.meta.url)));
  spec.objects[0].actor.model=model;
  let last,previous,initial;
  const groups={};
  const {metrics}=await simulateLocomotion(spec,{anchor,tune:{absorptionSeconds},probe({actors:[a],world,ground,dt}){
    if(a.mode==='fall')return;
    const {velocity:v}=centerOfMass(a.body);
    initial??=v.x;
    let impulse=0;
    for(const part of a.body.parts)world.contactPair(part.collider,ground,m=>{
      for(let i=0;i<m.numContacts();i++)impulse+=m.contactImpulse(i);
    });
    const mode=a.body.parts.some(p=>p.body.isKinematic())?'held':impulse>0?'ground':'air';
    if(last){
      const key=mode==='air' && previous!=='air'?'release':mode;
      const g=groups[key]??={ticks:0,dvx:0,maxError:0};
      g.ticks++;g.dvx+=v.x-last.x;
      g.maxError=Math.max(g.maxError,Math.abs((v.y-last.y)/dt+9.81));
    }
    last=v;previous=mode;
  }});
  console.log(JSON.stringify({model,anchor,absorptionSeconds,initial,last:last?.x,groups,fall:metrics.actors.ator.fall?.seconds??null,floor:metrics.max_floor_m}));
}
