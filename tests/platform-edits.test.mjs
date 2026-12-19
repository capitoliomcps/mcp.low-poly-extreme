// Exercise the actual timeline dialog and its opaque sRGB composition offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { chromium } from 'playwright';
import { build } from 'esbuild';
import { readPilot } from '../scripts/ual-pilot.mjs';

const python = process.env.LOW_POLY_PYTHON || 'python3';
const json = async path => JSON.parse(await readFile(path));
const evidence = process.env.EDIT_EVIDENCE;
const record = async (name,value) => {
  if (evidence) await writeFile(join(evidence,name+'.json'),JSON.stringify(value,null,2));
};

test('platform • inclusive maps, image dissolve, version recovery and filtered connection', async t => {
  const dir = await mkdtemp(join(tmpdir(),'platform-edits-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const env = {PATH:process.env.PATH,LOW_POLY_WORKSPACE_DIR:dir,LOW_POLY_PROJECT_ROOTS:'[]',
    LOW_POLY_UPDATE_CHECK:'0',LOW_POLY_COMPACT_HISTORY:'0'};
  // Reuse 09a's pinned Python outputs when available. Standalone runs rebuild
  // the two revisions and the maps in a fresh workspace.
  const inputs = process.env.EDIT_INPUTS || dir;
  if (inputs === dir) execFileSync(python,['-c',`
import sys,os
sys.path.insert(0,"tests")
from test_take_edits import build_source, alternatives, evidence, timeline, server, frame_map, PROJECT
refs={v:build_source(v) for v in ("yes","no")}
for name,clips in alternatives(refs).items():
    edit=timeline.plan(server,PROJECT,1,[timeline.Clip(**c) for c in clips])
    evidence("edit-"+name,dict(edit=edit,mapping=frame_map(edit)))
`],{env:{...env,EDIT_EVIDENCE:dir},timeout:180000});
  const scenes = {}, edits = {}, expected = {};
  for (const v of ['yes','no']) {
    const src = await json(join(inputs,'source-'+v+'.json'));
    const {scene_id,revision} = await json(join(inputs,'receipt-'+v+'.json'));
    scenes[scene_id+'/'+revision] = src;
    if (inputs !== dir) {
      const folder = join(dir,'default',scene_id,'revisions',revision);
      await mkdir(folder,{recursive:true});
      await writeFile(join(folder,'scene.json'),JSON.stringify(src));
      await writeFile(join(folder,'revision.json'),JSON.stringify({scene_id,revision,created_at:'2026-12-18'}));
    }
  }
  for (const key of [...Object.keys(await json('tests/fixtures/platform-edits.json')),'mix']) {
    const {edit,mapping} = await json(join(inputs,'edit-'+key+'.json'));
    edits[key] = edit;
    expected[key] = mapping;
  }
  const client = new Client({name:'edits',version:'1'});
  await client.connect(new StdioClientTransport({command:python,args:['server.py'],env}));
  t.after(() => client.close());
  const calls = [];
  await build({stdin:{resolveDir:process.cwd(),contents:`
    export {attachTimeline,saveSelection} from './web/timeline.js';
    export {frameSources} from './web/timeline-preview.js';
    export {createScene} from './web/scene.js';
    export {preloadRiders} from './web/rider.js';`},
    bundle:true,globalName:'app',loader:{'.glb':'binary'},outfile:join(dir,'app.js'),
    define:{__UAL_PILOT__:JSON.stringify((await readPilot()).toString('base64'))}});
  const dialog = (await readFile('web/director-app.html','utf8')).match(/<dialog id="timeline-dialog"[\s\S]*?<\/dialog>/)[0];
  await writeFile(join(dir,'index.html'),'<meta charset="utf-8"><button id="timeline-open"></button>'+dialog+
    '<script src="app.js"></script>');
  const browser = await chromium.launch({executablePath:[process.env.LOW_POLY_CHROMIUM_PATH,chromium.executablePath(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/chromium'].find(p=>p && existsSync(p)),
    args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  t.after(() => browser.close());
  const page = await browser.newPage({offline:true});
  const errors = [];
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('rpc',async (name,args)=>{
    calls.push(name);
    const answer = await client.callTool({name,arguments:args});
    if (answer.isError) throw Error(answer.content[0].text);
    return answer.structuredContent ?? JSON.parse(answer.content[0].text);
  });
  await page.goto(pathToFileURL(join(dir,'index.html')).href);
  const maps = await page.evaluate(edits => Object.fromEntries(Object.entries(edits).map(([k,edit])=>
    [k,Array.from({length:edit.frames},(_,i)=>app.frameSources(edit,i+1))])),edits);
  assert.deepEqual(maps,expected);
  await record('preview-maps',maps);
  const recovery = await page.evaluate(async edits=>{
    const project = 'default';
    const clips = key => edits[key].clips.map(({scene_id,revision,first,last,camera_id,transition,transition_frames})=>
      ({scene_id,revision,first,last,camera_id,transition,transition_frames}));
    const empty = await rpc('get_low_poly_timeline',{project});
    const wanted = clips('Gesto-yes');
    // An append-only project never permits the dialog's replace operation.
    for (const extra of [{history_id:'a'.repeat(32)},{history:{version:1}}]) {
      const seen = [];
      try {
        await app.saveSelection(async name=>seen.push(name),{...empty,...extra},wanted);
        throw Error('Expected a read-only history');
      } catch (error) {
        if (!error.message.includes('somente para leitura') || seen.length) throw error;
      }
    }
    const lost = await app.saveSelection(async (tool,args)=>{
      const data = await rpc(tool,args);
      if (tool==='save_low_poly_timeline') throw Error('Conexão perdida');
      return data;
    },empty,wanted);
    const retry = await app.saveSelection(rpc,empty,wanted);
    const concurrent = await app.saveSelection(async (tool,args)=>{
      if (tool==='save_low_poly_timeline')
        await rpc(tool,{...args,clips:clips('Dupla-no')});
      return rpc(tool,args);
    },retry.data,clips('Atraso-yes'));
    const conflict = await app.saveSelection(rpc,retry.data,wanted);
    // A stale read with the same version is still not our base. Mutate only
    // one field of the last clip, including options with equivalent images.
    const differences = [];
    for (const [key,value] of Object.entries({scene_id:'other',revision:'abcdef123456',first:146,last:239,
      camera_id:'escuta',primary:true,transition:'white',transition_frames:1})) {
      const modified = structuredClone(retry.data);
      modified.clips.at(-1)[key] = value;
      try {
        await app.saveSelection(async tool=>{
          if (tool!=='get_low_poly_timeline') throw Error(tool);
          return modified;
        },retry.data,clips('Atraso-yes'));
      } catch (error) {
        if (error.message.includes('inválida')) differences.push(key);
      }
    }
    let refused = false;
    try { await app.saveSelection(rpc,conflict.data); } catch { refused = true; }
    return {lost,retry,concurrent,conflict,refused,differences};
  },edits);
  assert.match(recovery.lost.notice,/confirmada/);
  assert.equal(recovery.lost.data.version,1);
  assert.deepEqual(recovery.retry.data,recovery.lost.data);
  assert.match(recovery.concurrent.notice,/Outra edição/);
  assert.deepEqual(recovery.conflict,recovery.concurrent);
  assert.equal(recovery.conflict.data.version,2);
  assert.deepEqual(recovery.conflict.data.clips,edits['Dupla-no'].clips);
  assert.ok(recovery.refused);
  assert.equal(recovery.differences.length,8);
  assert.equal(calls.filter(n=>n==='save_low_poly_timeline').length,3); // winner, competitor, refused CAS
  assert.ok(calls.every(n=>['save_low_poly_timeline','get_low_poly_timeline'].includes(n)));
  await record('recovery',{calls,recovery});

  const filtered = await page.evaluate(({edit,scenes})=>{
    const panel = Object.fromEntries([...document.querySelectorAll('[id]')].map(el=>[el.id,el]));
    const first = edit.clips[0], called = [];
    window.el = key => panel['timeline-'+key];
    window.enabled = false;
    app.attachTimeline(panel,()=>({...first,project:edit.project,frames:240}),async (tool,args)=>{
      called.push(tool);
      if (tool==='get_low_poly_capabilities') return {cinema:{timeline:enabled,read_timeline:enabled}};
      if (tool==='get_low_poly_timeline') return edit;
      if (tool==='get_low_poly_timeline_source') return scenes[args.scene_id+'/'+args.revision];
      throw Error(tool);
    },x=>x);
    el('open').click();
    return called;
  },{edit:edits.mix,scenes});
  assert.deepEqual(filtered,['get_low_poly_capabilities']);
  assert.ok(await page.locator('#timeline-add').isDisabled());
  assert.match(await page.locator('#timeline-status').textContent(),/indisponível/);
  await page.evaluate(()=>{window.enabled=true; el('refresh').click();});
  await page.waitForFunction(()=>el('strip').children[1]?.firstChild.dataset.ready);
  const rows = await page.evaluate(async ({scenes,edit})=>{
    const viewers = [];
    for (const c of edit.clips) {
      const spec = scenes[c.scene_id+'/'+c.revision];
      await app.preloadRiders(spec);
      const canvas = document.createElement('canvas');
      const viewer = app.createScene(canvas,{...spec,width:480,height:270,active_camera:c.active_camera});
      const ctx = document.createElement('canvas').getContext('2d',{willReadFrequently:true});
      ctx.canvas.width=480; ctx.canvas.height=270;
      viewers.push(q=>{
        viewer.draw(q);
        ctx.drawImage(canvas,0,0);
        return ctx.getImageData(0,0,480,270).data;
      });
    }
    const rows = [];
    for (const q of [108,109,120,121,115,110,111,112,113,114,116,117,118,119,109]) {
      el('seek').value=q;
      el('seek').oninput();
      for (let i=0;i<300 && !el('time').textContent.startsWith('q'+q+' /');i++)
        await new Promise(requestAnimationFrame);
      if (!el('time').textContent.startsWith('q'+q+' /')) throw Error(el('time').textContent);
      const image = el('screen').getContext('2d').getImageData(0,0,480,270).data;
      const a = viewers[0](Math.min(q,120)), b = viewers[1](Math.max(q+12,121));
      const t = (q-108)/13;
      let peak=0, diff=0, signal=0;
      for (let i=0;i<image.length;i++) {
        const error = Math.abs(image[i]-((1-t)*a[i]+t*b[i]));
        peak=Math.max(peak,error);
        diff+=error;
        signal+=Math.abs(a[i]-b[i]);
      }
      rows.push({q,t,peak,mean:diff/image.length,signal:signal/image.length,
        png:[109,115,120].includes(q)?el('screen').toDataURL().split(',')[1]:null});
    }
    el('close').click();
    return rows;
  },{scenes,edit:edits.mix});
  for (const {q,png} of rows) if (png && evidence)
    await writeFile(join(evidence,'mix-'+q+'.png'),Buffer.from(png,'base64'));
  await record('pixels',rows.map(({png,...metrics})=>metrics));
  for (const {q,peak,mean,signal} of rows)
    assert.ok(peak<=2 && mean<0.6 && signal>5,JSON.stringify({q,peak,mean,signal}));
  await verifyDialog(page,dir,edits,scenes);
  assert.deepEqual(errors,[]);
});

// The bridge can return another project's data even when the request was correct.
// Use two real lists, then inject replies only. No edit may reach either list.
async function verifyDialog(page,dir,edits,scenes) {
  await page.reload();
  for (const name of ['origin','other','empty']) {
    await cp(join(dir,'default'),join(dir,name),{recursive:true,filter:p=>!p.endsWith('.timeline.json')});
  }
  const snapshots = await page.evaluate(async edits=>{
    const save = (project,key,expected_version=0) => rpc('save_low_poly_timeline',{project,expected_version,
      clips:edits[key].clips.map(({scene_id,revision,first,last,camera_id})=>({scene_id,revision,first,last,camera_id}))});
    return [await save('origin','Gesto-yes'),await save('other','Dupla-no'),await save('other','Atraso-no',1)];
  },edits);
  const files = () => Promise.all(['origin','other'].map(project=>readFile(join(dir,project,'.timeline.json'),'utf8')));
  const before = await files();
  await page.evaluate(({snapshots,scenes})=>{
    const panel = Object.fromEntries([...document.querySelectorAll('[id]')].map(el=>[el.id,el]));
    window.el = key => panel['timeline-'+key];
    window.bridge = {writes:true,calls:[],inject:[],project:'origin',snapshots};
    app.attachTimeline(panel,()=>({...snapshots[0].clips[0],project:bridge.project,frames:240}),async (tool,args)=>{
      bridge.calls.push([tool,args.project,args.scene_id]);
      if (tool==='get_low_poly_capabilities') return {cinema:{timeline:bridge.writes,read_timeline:true,...bridge.profile}};
      if (tool==='get_low_poly_timeline_source') return scenes[args.scene_id+'/'+args.revision];
      if (tool==='get_low_poly_timeline' && bridge.inject.length) {
        const reply = bridge.inject.shift();
        if (reply==='failure') throw Error('Falha na ponte');
        if (reply) return reply;
      }
      return rpc(tool,args);
    },x=>x);
    window.closeDialog = () => new Promise(resolve=>{
      el('dialog').addEventListener('close',()=>resolve(true),{once:true});
      el('close').click();
    });
    window.blend = value=>{
      const row = el('list').children[1];
      const select = row.querySelector('select');
      select.value='dissolve';
      select.onchange();
      const input = row.querySelector('input');
      if (value==='Infinity') Object.defineProperty(input,'valueAsNumber',{value:Infinity});
      else input.value=value;
      row.querySelector('button').click();
    };
  },{snapshots,scenes});
  const ready = () => page.waitForFunction(()=>el('time').textContent.startsWith('q1 /') && !el('editor').disabled);
  const invalid = async () => {
    await page.waitForFunction(()=>/inválida|Falha na ponte/.test(el('status').textContent));
    assert.ok(await page.evaluate(()=>el('editor').disabled && el('preview').hidden && !el('list').children.length));
  };
  for (const other of snapshots.slice(1)) {
    await page.evaluate(b=>{bridge.inject=[b]; el('open').click();},other);
    await invalid();
    await page.evaluate(()=>el('refresh').click());
    await ready();
    await page.evaluate(b=>{bridge.inject=[b]; el('refresh').click();},other);
    await invalid();
    await page.evaluate(()=>closeDialog());
  }
  for (const bad of [{version:-1},{version:1.5},{version:'1'},{clips:null},{clips:[{}]},{clips:[]}]) {
    await page.evaluate(b=>{bridge.inject=[{...bridge.snapshots[0],...b}]; el('open').click();},bad);
    await invalid();
    await page.evaluate(()=>closeDialog());
  }
  await page.evaluate(()=>{bridge.inject=['failure']; el('open').click();});
  await invalid();
  await page.evaluate(()=>el('refresh').click());
  await ready();
  await page.evaluate(()=>{bridge.inject=[bridge.snapshots[1]]; el('list').lastChild.lastChild.click();});
  await invalid();
  await page.evaluate(()=>el('refresh').click());
  await ready();
  await page.evaluate(()=>{bridge.inject=[null,bridge.snapshots[2]]; blend(49);});
  await invalid();
  await page.evaluate(()=>el('refresh').click());
  await ready();
  await page.evaluate(()=>{el('seek').value=73; el('seek').oninput();});
  await page.waitForFunction(()=>el('time').textContent.startsWith('q73 /'));
  const image = () => page.evaluate(()=>el('screen').toDataURL());
  const original = await image();
  await page.evaluate(()=>blend(49));
  await page.waitForFunction(()=>el('status').textContent.includes('reduza a transição'));
  const refused = await page.evaluate(()=>({time:el('time').textContent,msg:el('status').textContent,width:el('screen').width}));
  assert.match(refused.time,/^q73 \/ 240/);
  assert.match(refused.msg,/versão 1/);
  assert.equal(refused.width,480);
  for (const value of ['', 'Infinity']) {
    await page.evaluate(value=>blend(value),value);
    assert.match(await page.locator('#timeline-status').textContent(),/inteiros/);
    assert.equal(await image(),original);
  }
  await page.evaluate(()=>{bridge.writes=false; el('refresh').click();});
  await ready();
  assert.match(await page.locator('#timeline-status').textContent(),/Somente leitura/);
  const count = await page.evaluate(()=>bridge.calls.length);
  await page.locator('#timeline-play').click();
  await page.waitForFunction(()=>Number(el('seek').value)>1);
  await page.locator('#timeline-play').click();
  await page.locator('#timeline-seek').press('End');
  await page.waitForFunction(()=>el('time').textContent.startsWith('q240 /'));
  await page.locator('#timeline-strip button').nth(1).click();
  await page.waitForFunction(()=>el('time').textContent.startsWith('q49 /'));
  await page.evaluate(()=>{el('multi').open=true;});
  await page.waitForFunction(()=>el('angles').children.length>1);
  const readonly = await page.evaluate(()=>{
    const controls = [...document.querySelectorAll('#timeline-list :is(button,select,input),#timeline-angles button,#timeline-add')];
    const disabled = controls.every(c=>c.matches(':disabled'));
    for (const c of controls) c.click();
    const strip = el('strip');
    const dataTransfer = new DataTransfer();
    strip.firstChild.dispatchEvent(new DragEvent('dragstart',{dataTransfer}));
    strip.lastChild.dispatchEvent(new DragEvent('drop',{dataTransfer}));
    return {disabled,draggable:strip.firstChild.draggable,time:el('time').textContent};
  });
  assert.deepEqual(readonly,{disabled:true,draggable:false,time:'q49 / 240 · trecho 2'});
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(()=>bridge.calls.length),count);
  await page.evaluate(()=>closeDialog());
  for (const project of ['origin','empty']) {
    await page.evaluate(project=>{
      bridge.project=project; bridge.writes=true;
      bridge.profile={timeline_replace:false,timeline_append:'append_low_poly_timeline_version'};
      el('open').click();
    },project);
    await page.waitForFunction(()=>el('status').textContent.includes('Somente leitura.') && !el('editor').disabled);
    assert.ok(await page.evaluate(()=>el('add').disabled));
    await page.evaluate(()=>closeDialog());
  }
  await page.evaluate(()=>{bridge.profile={}; bridge.project='empty'; bridge.writes=true; el('open').click();});
  await page.waitForFunction(()=>el('status').textContent.includes('Montagem vazia'));
  assert.ok(await page.evaluate(()=>el('preview').hidden && !el('list').children.length && !el('add').disabled));
  const calls = await page.evaluate(()=>bridge.calls);
  assert.ok(calls.every(([,p,scene])=>p!=='other' && scene!=='plataforma-no'));
  assert.equal(calls.filter(([tool])=>tool==='save_low_poly_timeline').length,2); // both invalid dissolves
  assert.deepEqual(await files(),before);
  assert.ok(!existsSync(join(dir,'empty','.timeline.json')));
  await record('dialog',{calls,refused,readonly,unchanged:true,versions:snapshots.map(s=>s.version)});
}
