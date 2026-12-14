import * as THREE from 'three';

// A directed two-beat recovery on level ground. Use the actual peak load,
// including reach refusal, and never accumulate time from previous draws.
export function recoveryStep(t, contact, peakForce) {
  const {release,end,point} = contact;
  if (t <= release || t >= end) return null;
  const shift = peakForce * point[2] / (70 * 9.81);
  const amount = THREE.MathUtils.smoothstep(shift,.025,.055);
  if (!amount) return null;
  const u = (t-release)/(end-release);
  const leg = u <= .5 ? u : 1-u;
  const travel = THREE.MathUtils.smoothstep(leg,.10,.42);
  const weight = THREE.MathUtils.smoothstep(leg,0,.25);
  const lift = 16 * travel**2 * (1-travel)**2;
  return {
    phase: leg < .10 ? 'shift' : leg >= .42 ? 'brace' : u < .5 ? 'back' : 'return',
    back: .11*amount*travel, lift:.035*amount*lift,
    hipsBack:.067*amount*travel, hipsDown:.023*amount*weight,
    hipsLeft:.04*amount*weight,
  };
}

const pos = bone => bone.getWorldPosition(new THREE.Vector3());
const rotation = bone => bone.getWorldQuaternion(new THREE.Quaternion());
function rotate(bone,delta) {
  const next = delta.multiply(rotation(bone));
  bone.quaternion.copy(rotation(bone.parent).invert().multiply(next));
  bone.updateWorldMatrix(false,true);
}

// Solve hip-knee-ankle as two segments. The shin stays rigid relative
// to the knee and the foot maintains its original orientation.
function plant({thigh,knee,foot,target,axis,pole},forward,blend) {
  const hip = pos(thigh), joint = pos(knee), ankle = pos(foot);
  const a = hip.distanceTo(joint), b = joint.distanceTo(ankle);
  const line = target.clone().sub(hip);
  const d = THREE.MathUtils.clamp(line.length(),Math.abs(a-b)+1e-8,a+b-1e-8);
  line.normalize();
  const along = (a*a-b*b+d*d)/(2*d);
  const lateral = pole.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(axis,line));
  // Rotate the original bend plane continuously as the knee flexes.
  const front = forward.clone().addScaledVector(line,-forward.dot(line)).normalize();
  const angle = Math.atan2(line.dot(lateral.clone().cross(front)),lateral.dot(front));
  lateral.applyAxisAngle(line,angle*blend);
  const toKnee = line.clone().multiplyScalar(along)
    .addScaledVector(lateral,Math.sqrt(Math.max(0,a*a-along*along)));
  const align = (from,to) => new THREE.Quaternion().setFromUnitVectors(from.normalize(),to.normalize());
  const orientation = rotation(foot);
  rotate(thigh,align(joint.sub(hip),toKnee));
  rotate(knee,align(pos(foot).sub(pos(knee)),target.clone().sub(pos(knee))));
  rotate(foot,orientation.multiply(rotation(foot).invert()));
  return pos(foot).distanceTo(target);
}

export function recoveryRig(group,bones) {
  const pelvis = bones.get('pelvis');
  const legs = ['L','R'].map(side=>({
    thigh:bones.get('thigh'+side), knee:bones.get('knee'+side), foot:bones.get('foot'+side),
  }));
  // supportedPose owns the pelvis and thighs. Reset the other joints before
  // any reach probe, including a direct seek from a recovery to frame one.
  const rest = legs.flatMap(({knee,foot})=>[knee,foot]).map(b=>[b,b.quaternion.clone()]);
  return (step,direction) => {
    for (const [b,q] of rest) b.quaternion.copy(q);
    pelvis.updateWorldMatrix(true,true);
    if (!step) return null;
    const scale = group.getWorldScale(new THREE.Vector3()).x;
    const goals = legs.map(({thigh,knee,foot},i)=>{
      const origin = pos(thigh), target = pos(foot);
      const axis = target.clone().sub(origin).normalize();
      const pole = pos(knee).sub(origin);
      pole.addScaledVector(axis,-pole.dot(axis)).normalize();
      if (i) target.addScaledVector(new THREE.Vector3(-direction*step.back,step.lift,0),scale);
      return {thigh,knee,foot,target,axis,pole};
    });
    const shift = new THREE.Vector3(-direction*step.hipsBack,-step.hipsDown,-direction*step.hipsLeft);
    pelvis.position.copy(pelvis.parent.worldToLocal(pos(pelvis).addScaledVector(shift,scale)));
    pelvis.updateWorldMatrix(true,true);
    const errors = goals.map(goal=>plant(goal,new THREE.Vector3(direction,0,0),
      THREE.MathUtils.smoothstep(step.hipsDown,0,.018)));
    return {phase:step.phase, back_m:step.back*scale, lift_m:step.lift*scale,
      support_error_m:errors[0], swing_error_m:errors[1]};
  };
}
