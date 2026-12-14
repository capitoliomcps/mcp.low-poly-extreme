import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright';
import {loadPairTrack} from '../scripts/load-pair-track.mjs';

const root = fileURLToPath(new URL('..',import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('external contact track is verified before preview, including frozen takes', async t => {
  const folder = await mkdtemp(join(tmpdir(),'track-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const file = join(folder,'scene.json');
  const raw = '{"tracks":{}}';
  const scene = {body_interaction:{track_ref:hash(raw),captured_seconds:[1]}};
  await writeFile(join(folder,'pair-poses.json'),raw+' ');
  assert.throws(()=>loadPairTrack(scene,file),/alterada/);
  await writeFile(join(folder,'pair-poses.json'),raw);
  loadPairTrack(scene,file);
  assert.deepEqual(scene.body_interaction,{track:{tracks:{}},captured_seconds:[1]});
});

test('multicontact playback and clean capture agree pixel for pixel after arbitrary seeks', async t => {
  const folder = await mkdtemp(join(tmpdir(),'pair-pixels-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const file = join(root,'examples/apoio-multiplo.json');
  const spec = JSON.parse(await readFile(file));
  execFileSync(process.execPath,['scripts/build-preview.mjs','--spec',file,'--out',folder],{cwd:root});
  const browser = await chromium.launch({executablePath:process.env.LOW_POLY_CHROMIUM_PATH,
    args:['--enable-unsafe-swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:spec.width,height:spec.height}});
  const url = pathToFileURL(join(folder,'scene.html')).href;
  const reference = new Map();
  for (const capture of [false,true]) {
    await page.goto('about:blank');
    await page.goto(url+(capture?'#capture':''));
    await page.waitForFunction(()=>window.lowPolyReady || window.lowPolyError);
    assert.equal(await page.locator('.controls').isVisible(),!capture);
    for (const frame of capture?[65,22,1,41,18,22,40]:[1,18,22,40,41,65]) {
      const {image,state} = await page.evaluate(f=>{
        if (window.lowPolyError) throw Error(window.lowPolyError);
        window.lowPolyDrawFrame(f);
        return {image:document.querySelector('canvas').toDataURL(),state:window.lowPolyInspectFrame().body_interaction};
      },frame);
      const result = {pixels:hash(image),state};
      if (capture) assert.deepEqual(result,reference.get(frame),'frame '+frame);
      else reference.set(frame,result);
    }
  }
  assert.ok(new Set([...reference.values()].map(r=>r.pixels)).size>1);
  assert.ok([...reference.values()].some(r=>r.state.contacts?.length>=2));
});
