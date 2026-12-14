// Constant-height inverted pendulum, on the ground plane in scene XYZ.
// Predict one possible step, without applying any impulse to the rig.
export function predictBalance({center,velocity,feet,scale=1}, {blocked=false,delay=.18,reach=.65*scale,gravity=9.81}={}) {
  if (![...center,...velocity,scale,delay,reach,gravity].every(Number.isFinite) ||
      Math.min(center[2],scale,gravity)<=0 || delay<0 || reach<0) throw Error('Parâmetros de equilíbrio inválidos.');
  const omega=Math.sqrt(gravity/center[2]);
  const capture=center.slice(0,2).map((x,i)=>x+velocity[i]/omega);
  const support=feet.filter(f=>f.min_z<=.02*scale);
  const result={capture, support:support.map(f=>f.side)};
  if(!support.length) return {...result,phase:'airborne'};
  // Closest point on the segment joining the supporting sole centres.
  const a=support[0].xy, b=support.at(-1).xy;
  const d=b.map((x,i)=>x-a[i]);
  const dot=(u,v)=>u[0]*v[0]+u[1]*v[1];
  const delta=capture.map((x,i)=>x-a[i]);
  const t=Math.max(0,Math.min(1,dot(delta,d)/(dot(d,d)||1)));
  const pivot=a.map((x,i)=>x+t*d[i]);
  const distance=Math.hypot(...pivot.map((x,i)=>capture[i]-x));
  // Conservative circular sole approximation.
  const margin=.045*scale-distance;
  if(margin>=0) return {...result,phase:'stable',margin};
  const factor=Math.exp(Math.min(40,omega*delay));
  const target=pivot.map((x,i)=>x+(capture[i]-x)*factor);
  return {...result,margin,target,required_reach_m:distance*factor,
    phase:blocked?'blocked':distance*factor<=reach?'step':'beyond_reach'};
}
