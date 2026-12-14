// Local release check. No user workspace or network. Run from the repository root.
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {Vector3, Quaternion} from 'three';
import {SEGMENTS} from '../web/body-segments.js';

const dir = mkdtempSync(join(tmpdir(),'pair-check-'));
const path = join(dir,'scene.json');
const multi = process.argv.includes('--multicontact');
const scene = JSON.parse(readFileSync(multi ? 'examples/apoio-multiplo.json' : 'examples/apoio-em-dupla.json'));
const pair = scene.body_interaction;
const run = () => execFileSync(process.execPath,['scripts/simulate-pair.mjs',path],
  {timeout:120000,maxBuffer:12*1024*1024});
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// Measure the displacement of each joint anchor independently of the engine's report.
function diagnostics({frames}) {
  let drift = 0;
  const indices = SEGMENTS.map(s=>SEGMENTS.findIndex(p=>p.name===s.parent));
  const offsets = [];
  for (const row of frames) {
    if (row.length !== 119 || !row.every(Number.isFinite)) throw Error('Trilha inválida');
    const p = i => new Vector3().fromArray(row,7*i);
    const q = i => new Quaternion().fromArray(row,7*i+3).normalize();
    for (let i=1;i<indices.length;i++) {
      const a = indices[i];
      const offset = p(i).sub(p(a)).applyQuaternion(q(a).invert());
      offsets[i] ??= offset;
      drift = Math.max(drift,offset.distanceTo(offsets[i]));
    }
  }
  return {drift_mm:drift*1000, pelvic_height_m:frames.at(-1)[1],
          displacement_x_m:frames.at(-1)[0]-frames[0][0]};
}

try {
  const bySetting = new Map();
  for (const fps of [16,24,25,60]) {
    scene.animation = {fps,frames:4*fps+1};
    for (const [activation,step,push] of [[1,false,100],[.5,true,100],[.5,false,450],[1,false,0],[.5,true,300]]) {
      Object.assign(pair,{activation:[1,activation],allow_step:[false,step],push});
      writeFileSync(path,JSON.stringify(scene));
      const begin = performance.now();
      const bytes = run();
      const elapsed = (performance.now()-begin)/1000;
      const {tracks,samples,metrics,events=[]} = JSON.parse(bytes);
      const contacts = samples.flatMap(s=>s.contacts ?? []);
      const simultaneous = Math.max(...samples.map(s=>s.contacts?.filter(c=>c.force_n>0).length ?? 0));
      if (multi) {
        const invalid = contacts.some(c => c.force_n < 0 || c.tangent_n > pair.multicontact.static_friction*c.force_n + 1e-5
          || ![c.force_n,c.tangent_n,...c.depth_m,...c.point,...c.normal].every(Number.isFinite));
        if (invalid || (push && !contacts.length) || (push === 100 && activation === .5 && simultaneous < 2)
            || samples.some(s => new Set(s.contacts?.map(c=>c.id)).size !== (s.contacts?.length ?? 0))
            || events.some((e,i)=>i && e.tick < events[i-1].tick)) process.exitCode = 1;
      }
      const result = {simultaneous,events:events.length,fps,activation,step,push,elapsed,bytes:bytes.length,sha:hash(bytes),
        actors:pair.actors.map(id=>diagnostics(tracks[id])),
        phases:pair.actors.map((_,i)=>[...new Set(samples.map(s=>s.phases[i]))]),
        peak_n:Math.max(...samples.map(s=>s.force_n)),
        penetration_mm:1000*Math.max(metrics.max_penetration_m,...samples.map(s=>s.penetration_m)),metrics};
      if (fps === 16) result.repeatable = hash(run())===result.sha;
      const key = JSON.stringify([activation,step,push]);
      if (fps === 16) bySetting.set(key,result.sha);
      result.same_track = result.sha === bySetting.get(key);
      const receiver = result.actors[1];
      result.wrong_direction = result.phases[1].includes('fall') && receiver.displacement_x_m < -.05;
      console.log(JSON.stringify(result));
      if (!result.same_track || result.wrong_direction || result.repeatable === false
          || !push && result.phases.some(phases=>phases.length !== 1 || phases[0] !== 'support')
          || metrics.max_joint_drift_m >= .002 || result.actors.some(a=>a.drift_mm >= 2)
          || !(result.penetration_mm <= 5) || samples.length !== 181
          || pair.actors.some(id=>tracks[id].frames.length !== samples.length)) process.exitCode = 1;
    }
  }
} finally {
  rmSync(dir,{recursive:true,force:true});
}
