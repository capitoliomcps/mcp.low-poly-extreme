// Offline regression matrix. Each process owns its Rapier instance. Split via --shard i/n.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {parseArgs} from 'node:util';
import {engine} from './node-scene.mjs';
import {loadedSlip, floorImpulse, peakImpulse10ms} from './contact-window.mjs';
import {kneeLoad} from './assistance.mjs';
import {simulateLocomotion} from './locomotion.mjs';
const {values}=parseArgs({options:{'plan-rise':{type:'boolean'},'rise-at':{type:'string'},'staged-kneel':{type:'boolean'},'hold-seconds':{type:'string',default:'5'},hz:{type:'string'},control:{type:'string'},shard:{type:'string',default:'0/1'},suite:{type:'string',default:'all'}}});
const [index,total]=values.shard.split('/').map(Number);
if(!(Number.isInteger(index)&&Number.isInteger(total)&&index>=0&&index<total)) throw Error('Use --shard 0/4 … 3/4');
if(!['all','gait','trip','assist','rise','hold','kneel-rise'].includes(values.suite)) throw Error('Unknown suite');
const {control}=values;
const riseTimes=values['rise-at']===undefined ? [4.6,5.2] : [Number(values['rise-at'])];
if(values['rise-at']!==undefined && (values.suite!=='kneel-rise' || !(riseTimes[0]>1.1 && riseTimes[0]<13)))
  throw Error('Use --rise-at with --suite kneel-rise, after 1.1 and before 13 seconds');
if(values['plan-rise'] && (!values['staged-kneel'] || values.suite!=='kneel-rise'))
  throw Error('Use --plan-rise with --staged-kneel --suite kneel-rise');
let assistanceFactory;
if(values['staged-kneel']){
  if(!['hold','kneel-rise'].includes(values.suite) || control!=='hybrid')
    throw Error('Use --staged-kneel --control hybrid --suite hold or kneel-rise');
  const {stagedKneel}=await import('./staged-kneel.mjs');
  assistanceFactory=(_,context)=>stagedKneel(context);
}
const holdSeconds=Number(values['hold-seconds']);
if(![5,8].includes(holdSeconds))throw Error('Use --hold-seconds 5 or 8');
const hz=values.hz===undefined ? undefined : Number(values.hz);
if(hz!==undefined && ![960,1920].includes(hz))throw Error('Use --hz 960 or 1920');
if(control!==undefined && !['pd','id','hybrid'].includes(control)) throw Error('Use --control pd, id or hybrid');
const runtime=await engine();
const base=JSON.parse(readFileSync(new URL('../examples/marcha-dinamica.json',import.meta.url)));
const models=['male','female'];
function setup(model,seconds,speed=1.3,gait='walk',fps=16){
  const spec=structuredClone(base);
  const actor=spec.objects[0];
  const frames=spec.animation.frames=1+Math.round(fps*seconds);
  spec.animation.fps=fps;
  actor.actor={...actor.actor,model,gait};
  actor.location=[-speed,0,0];
  actor.keyframes=speed?[{frame:frames,location:[speed*(seconds-1),0,0],rotation_z:0}]:[];
  return spec;
}
function partner(spec,gesture,x,delay){
  const b=spec.body_interaction;
  b.actors.push('apoio'); b.activation.push(1); b.allow_step.push(true);
  spec.objects.push({kind:'actor',id:'apoio',rotation_z:180,location:[x,0,0],
    actor:{model:spec.objects[0].actor.model==='male'?'female':'male',color:'#389ac9'},keyframes:[]});
  if(gesture)b.locomotion.assist={target:'ator',helper:'apoio',gesture,delay};
}
function* cases(){
  for(const model of models){
    for(const foot of ['L','R']){
      const spec=setup(model,holdSeconds,0);
      spec.body_interaction.locomotion={resume_route:false,kneel:{actor:'ator',at:1.1,foot}};
      yield ['hold',{model,foot},spec];
      for(const riseAt of riseTimes){
        const staged=setup(model,13,0);
        staged.body_interaction.locomotion={resume_route:false,
          kneel:{actor:'ator',at:1.1,foot},rise:{actor:'ator',at:riseAt}};
        yield ['kneel-rise',{model,foot,riseAt},staged];
      }
    }
    for(const gait of ['walk','run']){
      const speed=gait==='run'?3.5:1.3;
      for(const fps of [16,24,25,60])yield ['gait',{model,gait,fps},setup(model,11,speed,gait,fps)];
      for(const foot of ['L','R'])for(let phase=0;phase<5;phase++){
        const spec=setup(model,4,speed,gait);
        spec.body_interaction.locomotion.trip={actor:'ator',foot,at:1.1+phase*.08,duration:.18,force:400};
        yield ['trip',{model,gait,foot,phase},spec];
      }
    }
    for(const gesture of ['brace','under','grip'])for(const delay of [.15,.30,.60])
      for(const friction of [.3,.6,1])for(const force of [100,400,650])for(const at of [1.1,1.35]){
        const spec=setup(model,3);
        spec.body_interaction.friction=friction;
        spec.body_interaction.locomotion.trip={actor:'ator',foot:'R',force,at,duration:.18};
        partner(spec,gesture,.72+1.3*(at-1),delay);
        yield ['assist',{model,gesture,delay,friction,force,at},spec];
      }
    for(const foot of ['L','R'])for(const helper of ['absent','passive','active'])
      for(const friction of [.4,.9])for(const mode of ['kneel','walk','run','late']){
        const run=mode==='run';
        const spec=setup(model,6,mode==='kneel'?0:run?3.5:1.3,run?'run':'walk');
        const b=spec.body_interaction;
        b.friction=friction;
        if(mode==='kneel') b.locomotion.kneel={actor:'ator',at:1.1,foot};
        else b.locomotion.trip={actor:'ator',foot,force:650,duration:.25,at:mode==='late'?1.45:1.12};
        b.locomotion.rise={actor:'ator',at:3};
        if(helper!=='absent')partner(spec,helper==='active'?'under':null,mode==='kneel' ? .72 : 1.3,.18);
        yield ['rise',{model,foot,helper,friction,mode},spec];
      }
  }
}
let i=0;
for(const [suite,params,spec] of cases()){
  if(values.suite!=='all' && values.suite!==suite)continue;
  if(i++%total!==index)continue;
  const time=performance.now();
  async function evaluate(assistanceFactory, observeKnee){
    const hybrid=control==='hybrid';
    if(hybrid)spec.body_interaction.locomotion.control='hybrid';
    // Count consecutive loaded ticks, not just the first kneel_supported event.
    // The authored foot is the leading foot. The other knee must bear the load.
    const kneeForces=[], legForces=[];
    let legPeak=0, legPeakTime=null;
    let consecutive=0, longest=0, peak=0;
    const staged=suite==='kneel-rise';
    const finish=staged?{ticks:0,both:0,minHeightRatio:Infinity,maxTilt:0,maxSpeed:0}:undefined;
    let standHeight,initialYaw;
    const knee=(suite==='hold'||staged) ? (params.foot==='L'?'R':'L') : null;
    const loadedSlipM=knee ? {kneel:{L:0,R:0},rise:{L:0,R:0}} : undefined;
    const probe=!knee ? null : ({actors:[actor],world,dt,t})=>{
      if(t+spec.body_interaction.at<spec.body_interaction.locomotion.kneel.at)return;
      const distances=staged && t+spec.body_interaction.at>=params.riseAt ? loadedSlipM.rise : loadedSlipM.kneel;
      for(const side of ['L','R']){
        distances[side]+=loadedSlip(world,actor.body.part('foot'+side),dt,actor.body.mass*9.81);
        if(!Number.isFinite(distances[side]))throw Error('invalid foot contact speed');
      }
      if(staged){
        const pelvis=actor.body.part('pelvis').body;
        const height=pelvis.translation().y;
        standHeight??=height;
        // Pelvis local +Z projected onto the floor. An upright actor can still
        // have turned away from the authored direction during the rise.
        const {x,y,z,w}=pelvis.rotation();
        const yaw=Math.atan2(2*(x*z+w*y),1-2*(x*x+y*y));
        initialYaw??=yaw;
        const angle=yaw-initialYaw;
        finish.yawDeltaDeg=Math.atan2(Math.sin(angle),Math.cos(angle))*180/Math.PI;
        if(!Number.isFinite(finish.yawDeltaDeg))throw Error('invalid pelvic heading');
        const sceneTime=t+spec.body_interaction.at;
        if(sceneTime>=11){
          const q=pelvis.rotation(),v=pelvis.linvel();
          finish.ticks++;
          if(actor.loaded.L && actor.loaded.R)finish.both++;
          finish.minHeightRatio=Math.min(finish.minHeightRatio,height/standHeight);
          finish.maxTilt=Math.max(finish.maxTilt,Math.acos(Math.max(-1,1-2*(q.x*q.x+q.z*q.z))));
          finish.maxSpeed=Math.max(finish.maxSpeed,Math.hypot(v.x,v.y,v.z));
        }
        if(sceneTime>=params.riseAt)return;
      }
      const force=kneeLoad(world,actor.body.part('shin'+knee),dt);
      if(!Number.isFinite(force))throw Error('invalid knee load');
      kneeForces.push(force);
      const legForce=(floorImpulse(world,actor.body.part('thigh'+knee))+
        floorImpulse(world,actor.body.part('shin'+knee)))/dt;
      if(!Number.isFinite(legForce))throw Error('invalid leg load');
      legForces.push(legForce);
      if(legForce>legPeak){legPeak=legForce;legPeakTime=t;}
      peak=Math.max(peak,force);
      consecutive=force>=.1*actor.body.mass*9.81 ? consecutive+1 : 0;
      longest=Math.max(longest,consecutive);
    };
    const track=await simulateLocomotion(spec,{runtime,hz,probe:observeKnee ? step=>{probe(step); observeKnee(step);} : probe,assistanceFactory,tune:control&&!hybrid?{control}:{}});
    if(hybrid){
      const starts=track.events.filter(e=>e.kind==='physics_start');
      if(starts.length>1 || (suite!=='gait' && !starts.length))throw Error('missing or repeated physics_start');
      if(track.samples.some((s,i)=>s.authority!==(starts.length && i*track.tick_hz>=starts[0].tick*track.sample_hz?'physics':'reference')))
        throw Error('invalid control handoff');
    }
    const a=track.tracks.ator.frames;
    const b=spec.body_interaction;
    const n=Math.ceil(((spec.animation.frames-1)/spec.animation.fps-b.at)*60)+1;
    if(track.schema!==2 || track.samples.length!==n)throw Error('invalid clock');
    for(const id of b.actors){
      const frames=track.tracks[id].frames;
      if(frames.length!==n || frames.some(row=>row.length!==119 || !row.every(Number.isFinite)))throw Error('invalid poses');
      for(const row of frames)for(let j=3;j<119;j+=7)
        if(Math.abs(Math.hypot(...row.slice(j,j+4))-1)>.001)throw Error('invalid quaternion');
    }
    for(const s of track.samples){
      if(s.phases.length!==b.actors.length || s.floor_m.length!==b.actors.length ||
        !s.floor_m.every(Number.isFinite))throw Error('invalid sample');
    }
    const sampledFloor=Math.max(...track.samples.flatMap(s=>s.floor_m));
    const entryFloor=hybrid&&!track.events.some(e=>e.kind==='physics_start')?null:track.metrics.entry_floor_m;
    const floor=Math.max(track.metrics.max_floor_m??0,entryFloor??0,sampledFloor);
    const end=a.at(-1);
    const issues=[];
    // The support flags measure load, not geometry. Exclude the initial
    // unstepped sample and everything from the first fall onward.
    const fall=track.events.find(e=>e.id==='ator' && e.kind==='fall');
    const beforeFall=track.samples.slice(1,fall?Math.ceil(fall.tick*track.sample_hz/track.tick_hz):track.samples.length);
    const loaded=beforeFall.map(s=>s.support?.[0]);
    const measured=loaded.length>0 && loaded.every(pair=>pair?.length===2 && pair.every(x=>typeof x==='boolean'));
    const unloadedFraction=measured?loaded.filter(pair=>!pair.some(Boolean)).length/loaded.length:null;
    if(suite==='gait' && params.gait==='walk' && (unloadedFraction==null || unloadedFraction>.05))
      issues.push('support_loss');
    const slip=track.metrics.actors?.ator?.worst_stance_slip_m;
    if(suite==='gait' && (slip==null || slip>.005))issues.push('stance');
    if(suite==='gait' && Math.abs(end[2]-a[0][2])>.05)issues.push('lateral');
    if(floor>.003)issues.push('floor');
    if(track.metrics.max_joint_drift_m>=.002)issues.push('drift');
    if(suite==='gait' && (end[1]<.6 || track.samples.some(s=>s.phases.includes('fall')))) issues.push('fall');
    if(suite==='gait' && Math.abs(end[0]-spec.objects[0].keyframes[0].location[0])>.5) issues.push('progress');
    const events=track.events.map(e=>e.kind);
    const impacts={};
    for(const id of b.actors){
      const metrics=track.metrics.actors[id];
      const hit=metrics.fall;
      if(!hit)continue;
      const first=hit.first_contacts[0];
      // Include simultaneous contacts, regardless of segment traversal order.
      const headFirst=hit.head!=null && (!first || hit.head.seconds<=first.seconds);
      if(headFirst)issues.push('head_first:'+id);
      impacts[id]={first:first??null,head:hit.head,handsFirst:hit.hands_first,
        headFirst,energy_j:metrics.energy_j};
    }
    if(hybrid && track.events.some(e=>e.kind==='physics_start' && e.reason==='trip' &&
      e.tick!==track.events.find(t=>t.kind==='trip')?.tick))throw Error('trip timing mismatch');
    if(knee){
      if(longest<track.tick_hz)issues.push('short_knee_support');
      if(fall)issues.push('fall');
      if(track.events.some(e=>e.kind==='let_go'))issues.push('anchor_loss');
      if(track.events.findLast(e=>e.kind.startsWith('kneel_'))?.kind!=='kneel_supported')issues.push('knee_support');
    }
    if(staged){
      const complete=track.events.find(e=>e.id==='ator' && e.kind==='rise_complete');
      if(assistanceFactory){
        const transfer=track.events.find(e=>e.kind==='rise_transfer');
        const extension=track.events.find(e=>e.kind==='rise_extension');
        if(!transfer || !extension || !(extension.both_seconds>=.15) ||
           !(transfer.tick<extension.tick && extension.tick<complete?.tick))issues.push('load_transfer');
      }
      if(!complete || complete.seconds+b.at>11)issues.push('rise_unconfirmed');
      if(finish.ticks<2*track.tick_hz-1 || finish.both<.98*finish.ticks ||
          finish.minHeightRatio<.90 || finish.maxTilt>.15 || finish.maxSpeed>.15)
        issues.push('unstable_finish');
    }
    if(suite==='rise'){
      const outcome=kind=>track.events.some(e=>e.id==='ator' && e.kind===kind);
      if(params.mode==='kneel' && track.events.findLast(e=>e.id==='ator' && e.kind.startsWith('kneel_'))?.kind!=='kneel_supported')issues.push('knee_support');
      if(!outcome('rise_complete') && !(params.mode!=='kneel' && !fall && outcome('rise_skipped')))
        issues.push(outcome('rise_failed') ? 'rise_failed' : outcome('rise_skipped') ? 'rise_skipped' : 'rise_unconfirmed');
      const start=track.events.find(e=>e.id==='ator' && e.kind==='rise');
      if(params.mode!=='kneel' && start){
        const first=impacts.ator?.first;
        if(!first || start.tick/track.tick_hz-first.seconds < .1-1/track.tick_hz)
          issues.push('premature_rise');
      }
    }
    return {track,report:{suite,params,stagedKneel:values['staged-kneel'],control:control??'default',ms:Math.round(performance.now()-time),phases:track.samples.at(-1).phases,
      minPelvis:Math.min(...a.map(row=>row[1])),lastPelvis:a.at(-1)[1],events:[...new Set(events)],
      maxForce:track.metrics.max_contact_force_n,maxSampleForce:Math.max(...track.samples.map(s=>s.force_n??0)),drift:track.metrics.max_joint_drift_m,
      loadedSlipM,finish,kneeHold:knee?{side:knee,longest_s:longest/track.tick_hz,peak_n:peak,
        tick_hz:track.tick_hz,peak_impulse_10ms_ns:peakImpulse10ms(kneeForces,track.tick_hz)}:undefined,
      thighShinFloor:knee?{side:knee,peak_n:legPeak,peak_seconds_from_at:legPeakTime,
        peak_impulse_10ms_ns:peakImpulse10ms(legForces,track.tick_hz)}:undefined,
      anchors:Object.fromEntries(Object.entries(track.metrics.actors).map(([id,a])=>[id,a.anchored_reaction])),
      issues,impacts,entryFloor,sampledFloor,solverFloorAt:track.metrics.max_floor_at,firstFallSeconds:fall?fall.tick/track.tick_hz:null,unloadedFraction,slip,floor,endX:end[0],endZ:end[2],sha:createHash('sha256').update(JSON.stringify(track)).digest('hex')}};
  }
  try {
    let result;
    if(values['plan-rise']){
      const {planRise}=await import('./plan-rise.mjs');
      const {selected,attempts}=await planRise(evaluate);
      result=selected.report;
      result.attempts=attempts;
    }else result=(await evaluate(assistanceFactory)).report;
    if(result.issues.length)process.exitCode=1;
    console.log(JSON.stringify(result));
  }catch(error){
    console.log(JSON.stringify({suite,params,error:error.message}));
    process.exitCode=1;
  }
}
