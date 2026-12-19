// Targets for the same 17-body controller as free locomotion. No root forces.
// Units: Three world metres, seconds and SI. The arm reaches the predicted
// surface, not the centre of the other actor. Only real contacts transmit load.
import {Quaternion as Q, Vector3 as V, Matrix4, MathUtils} from 'three';

const clamp = MathUtils.clamp;
const up = new V(0,1,0);
const point = p => new V().copy(p.body.translation());
const rot = p => new Q().copy(p.body.rotation()).normalize();
const vel = (part,p) => new V().copy(part.body.velocityAtPoint(p));
const keyed = actor => Object.fromEntries(actor.parts.map(p=>[p.name,p]));
const ease = (s,a,b) => MathUtils.smoothstep(s,a,b);
const inverse = q => q.clone().invert();
const unit = (a,b) => b.clone().sub(a).normalize();

function arm(parts, side, goal, normal, weight) {
  const upper = parts['upper_arm'+side], lower = parts['forearm'+side], hand = parts['hand'+side];
  const shoulder = point(upper), elbow = point(lower), wrist = point(hand);
  const a = shoulder.distanceTo(elbow), b = elbow.distanceTo(wrist);
  const direction = unit(shoulder,goal);
  if (direction.lengthSq()<.99 || Math.min(a,b)<.03) return;
  const d = clamp(shoulder.distanceTo(goal),Math.abs(a-b)+.003,a+b-.001);
  const length = (d*d + a*a - b*b)/(2*d);
  const pole = unit(point(parts.thorax),shoulder);
  pole.y = -1;
  pole.addScaledVector(direction,-direction.dot(pole)).normalize();
  const mid = shoulder.clone().addScaledVector(direction,length)
    .addScaledVector(pole,Math.sqrt(Math.max(0,a*a-length*length)));
  const target = shoulder.clone().addScaledVector(direction,d);
  const turn = (p,start,end) => new Q().setFromUnitVectors(start,end).multiply(rot(p));
  const qa = turn(upper,unit(shoulder,elbow),unit(shoulder,mid));
  const qb = turn(lower,unit(elbow,wrist),unit(mid,target));
  const across = new V().crossVectors(up,normal);
  if(across.lengthSq()<.001) across.copy(direction).cross(normal);
  if(across.lengthSq()<.001) across.set(1,0,0);
  across.normalize();
  const fingers = new V().crossVectors(normal,across);
  const palm = new Q().setFromRotationMatrix(new Matrix4().makeBasis(across,fingers,normal));
  upper.target.slerp(inverse(rot(parts.thorax)).multiply(qa),weight);
  lower.target.slerp(inverse(qa).multiply(qb),weight);
  hand.target.slerp(inverse(qb).multiply(palm),weight);
}

// A reduced opposing finger pair around a forearm. Compress each side only
// inside the aperture. Their pinch normals cancel. Combined friction acts
// at the same point on both bodies. No welded joint or attraction at range.
export function gripContact(hand, forearm, wrist, closure, friction, dt, strength=1) {
  const q = rot(hand), origin = point(hand);
  const palm = new V(0,.077,.068).applyQuaternion(q).add(origin);
  const armStart = point(forearm), axis = point(wrist).sub(armStart);
  const u = palm.clone().sub(armStart).dot(axis)/Math.max(1e-8,axis.lengthSq());
  if (u<.15 || u>.92 || closure<=0) return null;
  const p = armStart.addScaledVector(axis,u);
  const offset = p.clone().sub(palm);
  const jaw = new V(1,0,0).applyQuaternion(q);
  const lateral = offset.dot(jaw);
  if (offset.addScaledVector(jaw,-lateral).length()>.029 || Math.abs(jaw.dot(axis.normalize()))>.65) return null;
  const squeeze = Math.min(85*strength, 8000*(.041-(.065-.035*closure)-Math.abs(lateral)));
  if(squeeze<=0) return null;
  const slip = vel(hand,p).sub(vel(forearm,p));
  slip.addScaledVector(jaw,-slip.dot(jaw));
  const limit = 2*friction*squeeze;
  const force = slip.multiplyScalar(100).clampLength(0,limit);
  const load = force.length();
  const impulse = force.multiplyScalar(dt);
  forearm.body.applyImpulseAtPoint(impulse,p,true);
  hand.body.applyImpulseAtPoint(impulse.clone().negate(),p,true);
  return {load, squeeze, limit, impulse:impulse.toArray(), point:p.toArray(), sliding:load>=limit-1e-8};
}

// Feed back horizontal mass-centre position and velocity through the ankles.
// The caller limits this torque to the loaded sole and muscle budget.
export function supportTorque(actor, bearing, normal) {
  if (!bearing.length || !(normal>0)) return new V();
  const base=new V(), error=new V();
  for(const side of bearing) base.add(point(actor.body.part('foot'+side)));
  base.divideScalar(bearing.length);
  for(const {body,mass} of actor.body.parts) {
    error.addScaledVector(body.worldCom(),2*mass/actor.body.mass);
    error.addScaledVector(body.linvel(),.55*mass/actor.body.mass);
  }
  // The ankle is behind the centre of the support area on the original rig.
  error.addScaledVector(base,-2).addScaledVector(actor.forward,-.07);
  return error.cross(new V(0,-normal,0));
}

// Sagittal reference relative to the anatomical frame. An attempt can fail:
// progress is always measured on the physical bodies, never from the pose timer.
function posture(actor, ref, t, rising, start, lead) {
  const p = keyed(actor);
  const forward = new V(0,0,1).applyQuaternion(ref.pelvis);
  forward.y=0; forward.normalize();
  const side = forward.clone().cross(up).normalize();
  const low = point(p.pelvis).y<.42;
  const turn = (name,angle) => {
    const part = p[name];
    const parent = typeof part.parent==='string'?part.parent:part.parent.name;
    const relative = inverse(ref[parent]).multiply(new Q().setFromAxisAngle(side,angle)).multiply(ref[name]);
    // The preceding kneel already supplies the low pose. Replaying the
    // standing reference here would launch the character before extension.
    part.target.copy(start[name]).slerp(relative,rising && start.fromKneel ? 1 : ease(t,0,.45));
  };
  const lower = rising ? 1-ease(t,.45,1.75) : ease(t,0,1.05);
  const lean = rising ? .55*(1-ease(t,.5,1.8)) : .32*lower;
  turn('abdomen',-lean*.64); turn('thorax',-lean*.36);
  turn('neck',lean*.42);
  for(const leg of ['L','R']) {
    const front = leg===lead;
    const flex = front ? 1.42 : .23;
    turn('thigh'+leg,flex*lower);
    turn('shin'+leg,-(front?1.55:1.80)*lower);
    turn('foot'+leg,(front ? .13 : .62)*lower);
    turn('upper_arm'+leg,(low ? .55 : 1.07)*lower+lean);
    turn('forearm'+leg,.37*lower);
  }
}

// Use the preceding solver step. A low knee or a collision at the ankle
// is insufficient. Only loaded contact near the knee with the static floor counts.
export function kneeLoad(world, shin, dt) {
  const knee=point(shin);
  if(!world || knee.y>.12) return 0;
  const collider=shin.body.collider(0);
  let impulse=0;
  world.contactPairsWith(collider, other=>{
    if(other.parent()!=null) return;
    world.contactPair(collider,other,(manifold,flipped)=>{
      for(let i=0;i<manifold.numContacts();i++){
        if(manifold.contactDist(i)>.002) continue;
        const local=flipped?manifold.localContactPoint2(i):manifold.localContactPoint1(i);
        if(local && Math.hypot(local.x,local.y,local.z)<=.12)
          impulse+=manifold.contactImpulse(i);
      }
    });
  });
  return impulse/dt;
}

export function createAssistance(config) {
  const {trip, assist, kneel, rise} = config.locomotion;
  const trigger = trip ?? kneel;
  const ref = Object.create(null), starting = Object.create(null), phase = Object.create(null), held = new Set();
  let riseStart = null, settled = 0, waiting = false;
  let reached = false, stableSeconds = 0, kneeSeconds = 0, kneeConfirmed = false, kneeSeen = false;
  return ({actors,seconds:elapsed,dt,tick}) => {
    // Authored cues use scene seconds. Stored events use the solver's local clock.
    const seconds=elapsed+(config.spec?.body_interaction?.at ?? 0);
    const phases={}, events=[], grip={};
    let force_n=0;
    const send = (id,kind,info={}) => events.push({tick,seconds:elapsed,id,kind,...info});
    for(const actor of actors) {
      const id=actor.id;
      ref[id] ??= Object.fromEntries(actor.parts.map(p=>[p.name,p.standing?.w!=null ? new Q().copy(p.standing):rot(p)]));
      const isRise=rise?.actor===id && seconds>=rise.at;
      const down=kneel?.actor===id && seconds>=kneel.at;
      if(!isRise && !down) continue;
      const part=keyed(actor), pelvis=point(part.pelvis);
      const label=isRise?'rise':'kneel';
      if(phase[id]==='recovered' || phase[id]==='failed') continue;
      // A cue is the earliest permitted start. Do not override balance or
      // protective arm targets mid-fall, even if the pelvis is already low.
      if(isRise && !down && riseStart===null){
        if(!actor.fallen && pelvis.y>.72){
          send(id,'rise_skipped'); phase[id]='recovered'; continue;
        }
        const quiet=actor.fallen && actor.impacted && Math.abs(part.pelvis.body.linvel().y)<.25;
        settled=quiet ? settled+dt : 0;
        if(settled+1e-9<.1) {
          if(!waiting)send(id,'rise_waiting');
          waiting=true;
          continue;
        }
        riseStart=seconds;
      }
      const t=seconds-(isRise ? riseStart??rise.at : kneel.at);
      if(!starting[id] || phase[id]!==label) {
        // The fall controller still targets the impact posture. Start a rise from
        // the actual resting pose, which can differ after rolling or sliding.
        starting[id]=Object.fromEntries(actor.parts.filter(p=>p.target).map(p=>{
          const parent=typeof p.parent==='string' ? part[p.parent] : p.parent;
          const pose=isRise && actor.fallen && parent
            ? inverse(rot(parent)).multiply(rot(p)) : p.target.clone();
          return [p.name,pose];
        }));
        starting[id].fromKneel=isRise && phase[id]==='kneel';
        if(starting[id].fromKneel && kneel) {
          const back=kneel.foot==='R'?'L':'R';
          const height=point(part['shin'+back]).y;
          if(!kneeSeen) send(id,'kneel_incomplete',{height_m:height});
        }
        phase[id]=label; send(id,label);
      }
      if(!isRise){
        const side=kneel.foot==='R'?'L':'R';
        const loaded=!actor.fallen && kneeLoad(config.world,part['shin'+side],dt)>0;
        // Debounce both transitions. A brief loss of contact does not end
        // the hold, but earlier support cannot certify an entire take.
        kneeSeconds=loaded===kneeConfirmed ? 0 : kneeSeconds+dt;
        if(kneeSeconds+1e-9>=.05){
          kneeSeconds=0;
          kneeConfirmed=loaded;
          kneeSeen ||= loaded;
          send(id,loaded?'kneel_supported':'kneel_lost',{side});
        }
      }
      phases[id]=label;
      posture(actor,ref[id],t,isRise,starting[id],kneel?.foot??"L");
      if(isRise && t>=1.8){
        const standing=pelvis.y>.78 && point(part.head).y>1.4 &&
          (actor.support.L || actor.support.R) && Math.abs(part.pelvis.body.linvel().y)<.25;
        // A single upright frame during a bounce is insufficient.
        stableSeconds=standing ? stableSeconds+dt : 0;
        const recovered=stableSeconds>=.2;
        if(recovered || t>=2.6){
          phase[id]=recovered?'recovered':'failed';
          send(id,recovered?'rise_complete':'rise_failed');
          delete phases[id];
        }
      }
    }
    if(assist && trigger) {
      const t=seconds-(trigger.at+assist.delay);
      const helper=actors.find(a=>a.id===assist.helper);
      const target=actors.find(a=>a.id===assist.target);
      const end=rise?Math.max(1.25,rise.at-trigger.at-assist.delay+1.9):1.5;
      if(t>=0 && t<end+.3 && !helper.fallen){
        if(!reached){send(helper.id,'reach',{gesture:assist.gesture}); reached=true;}
        phases[helper.id]='assist';
        const b=keyed(helper), a=keyed(target);
        const toward=point(a.thorax).sub(point(b.thorax)); toward.y=0; toward.normalize();
        if(toward.lengthSq()<.01)toward.set(1,0,0);
        const weight=ease(t,0,.28)*(1-ease(t,end,end+.30));
        const closure=ease(t,.23,.45)*(1-ease(t,end-.20,end));
        grip[helper.id]={L:0,R:0};
        for(const side of ['L','R']) {
          const hand=b['hand'+side];
          const other=side==='L'?'R':'L';
          const forearm=a['forearm'+other], wrist=a['hand'+other];
          const normal=assist.gesture==='under'?up.clone():toward;
          const goal=assist.gesture==='brace'
            ? point(a.thorax).lerp(point(a['upper_arm'+other]),.60).addScaledVector(normal,-.09)
            : point(forearm).lerp(point(wrist),.65).addScaledVector(normal,-.068);
          goal.addScaledVector(new V().copy(forearm.body.linvel()).clampLength(0,1),.04);
          if(assist.gesture!=='under')goal.y-=.077;
          arm(b,side,goal,normal,weight);
          let patch=null;
          if(assist.gesture==='grip'){
            grip[helper.id][side]=closure;
            patch=gripContact(hand,forearm,wrist,closure,.6,dt,
              config.spec?.body_interaction.activation?.[config.actors.indexOf(helper.id)]??1);
          }
          if(patch){
            force_n+=patch.load;
            if(!held.has(side))send(helper.id,'grip_engaged',{side,...patch});
            held.add(side);
          }else if(held.delete(side))send(helper.id,'grip_lost',{side});
        }
      } else if(held.size) {
        for(const side of held)send(helper.id,'grip_lost',{side});
        held.clear();
      }
    }
    return {phases,events,force_n,grip};
  };
}
