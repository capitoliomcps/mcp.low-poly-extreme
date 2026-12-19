// Test-only baker for the MCP transport. Never selected by a scene parameter.
import {readFile} from 'node:fs/promises';
import {simulateLocomotion} from '../scripts/locomotion.mjs';
import {planRise} from '../scripts/plan-rise.mjs';
import {stagedKneel} from '../scripts/staged-kneel.mjs';

const scene=JSON.parse(await readFile(process.argv[2],'utf8'));
const bake=(assistanceFactory,probe)=>simulateLocomotion(scene,{assistanceFactory,probe});
let track;
if(process.argv.includes('--plan-rise')){
  const result=await planRise(async (factory,probe)=>({track:await bake(factory,probe)}));
  track=result.selected.track;
  console.error(JSON.stringify(result.attempts));
}else track=await bake((_,context)=>stagedKneel(context));
process.stdout.write(JSON.stringify(track));
