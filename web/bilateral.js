// Reduced sagittal model. Each supported torso has one angular DOF.
// Positive rotation is away from the partner in each actor's local frame.
import { palmResponse } from './palm-contact.js';

export function jointTorque(error, speedError, activation, kp, kd, maxTorque) {
  const demand = kp*error + kd*speedError;
  return activation*Math.max(-maxTorque,Math.min(maxTorque,demand));
}

export function bilateral(config, pressure, levers) {
  const {touch,release,activation,palm_stiffness} = config;
  const hz = 240;
  const states = [{angles:[0,0], speeds:[0,0], impulse:0}];
  // Arms compensate most shoulder travel. Residual travel feeds back into
  // the common compression, so changing either controller affects both.
  function contact(s,t) {
    const travel = pressure(t)*.04;
    const loss = s.angles.reduce((sum,q,i)=>sum+.1*levers[i]*Math.sin(q),0);
    return palmResponse(Math.max(0,Math.min(travel,travel-loss))/.04,palm_stiffness);
  }
  function step(s,t,dt) {
    const f = contact(s,t).force_n;
    const speeds = s.speeds.map((w,i)=>{
      const q = s.angles[i];
      const motor = jointTorque(-q,-w,activation[i],360,44,24);
      const torque = f*levers[i]*Math.cos(q) + motor - 150*q - 32*w;
      return w+dt*torque/4;
    });
    return {speeds,angles:s.angles.map((q,i)=>q+dt*speeds[i]),impulse:s.impulse+dt*f};
  }
  return seconds=>{
    const ticks = Math.min( Math.max(0,seconds-touch),release-touch+2)*hz;
    const n = Math.floor(ticks);
    while(states.length<=n) {
      const i=states.length-1;
      states.push(step(states[i],touch+i/hz,1/hz));
    }
    const s=step(states[n],touch+n/hz,(ticks-n)/hz);
    return {...contact(s,seconds),transfer:{angles:s.angles,speeds:s.speeds,
      impulse_x_ns:[-s.impulse,s.impulse]}};
  };
}
