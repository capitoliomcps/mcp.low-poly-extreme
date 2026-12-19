import test from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,writeFile,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium} from 'playwright';
import {dependencies} from '../scripts/timeline-render.mjs';
import {verifyTimeline,verifyVisualOrder} from '../scripts/verify-video.mjs';

const json = async path=>JSON.parse(await readFile(path));
const htmlHash = async path=>createHash('sha256').update(await readFile(path)).digest('hex');
const evidence=process.env.EXPORT_EVIDENCE;
const record=async (name,data)=>{if(evidence) await writeFile(join(evidence,name+'.json'),JSON.stringify(data,null,2));};
const node=(script,...args)=>execFileSync(process.execPath,['scripts/'+script+'.mjs',...args],{timeout:120000});
async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'platform-export-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const spec=await json('tests/fixtures/platform-yes.json');
  spec.cameras=(await json('tests/fixtures/platform-cameras.json')).cameras;
  spec.lighting='platform_dusk_v1';
  async function build(name,data) {
    const dir=join(root,name);
    await mkdir(dir);
    await writeFile(join(dir,'spec.json'),JSON.stringify(data));
    node('build-preview','--spec',join(dir,'spec.json'),'--out',dir,'--no-impacts');
    return join(dir,'scene.html');
  }
  return {root,spec,build};
}

test('keys isolate view, format, pass, effects, clock, resources and motion',()=>{
  const spec={direction:{},animation:{fps:24},camera:{lens:46},cameras:[{id:'other',lens:55}],
    objects:[{id:'a'}],lighting:'x',width:960,height:540};
  const hash=(patch={},pass='color',bundle='a')=>dependencies(
    '<script id="scene-spec" type="application/json">'+JSON.stringify({...spec,...patch})+'</script>'+bundle,'engine')(null,7,pass);
  const first=hash();
  for (const next of [hash({camera:{lens:55}}),hash({camera:{lens:46,depth_of_field:.1}}),
    hash({lighting:'y'}),hash({width:320}),hash({},'depth'),hash({},'ids'),hash({},'clay')]) {
    assert.equal(next.state,first.state);
    assert.notEqual(next.image,first.image);
  }
  assert.deepEqual(hash({cameras:[]}),first);
  for (const next of [hash({animation:{fps:25}}),hash({objects:[]}),hash({physics_poses:{}}),hash({},'color','b')]) {
    assert.notEqual(next.state,first.state);
    assert.notEqual(next.image,first.image);
  }
});

test('real cache, seek, lens/light/body edits, dissolve neighbours and cold equivalence',async t=>{
  const {root,spec,build}=await fixture(t);
  const input=await build('base',spec);
  const runs={};
  async function render(name,html,cache='shared',first=95) {
    const clips=[{input:html,first,last:98,camera:'dupla'},{input:html,first:99,last:102,camera:'escuta'}];
    for (const clip of clips) clip.html_sha256=await htmlHash(html);
    const map=Array.from({length:103-first-2},(_,i)=>{
      const frame=first+i,layers=[];
      if(frame<=98) layers.push({index:0,frame});
      if(frame>=97) layers.push({index:1,frame:frame+2});
      return {layers,effect:'dissolve',duration:2,step:frame-97};
    });
    const request={schema:'timeline/1',cache:join(root,cache),clips,map,width:960,height:540,fps:24};
    const path=join(root,'request.json'),out=join(root,name+'-out');
    await writeFile(path,JSON.stringify(request));
    node('render','--sequence',path,'--out',out);
    const report=await json(join(out,'render.json'));
    assert.match(report.renderer,/SwiftShader/i);
    runs[name]=report;
    return report;
  }
  const base=await render('base',input);
  const repeat=await render('repeat',input);
  assert.equal(repeat.cache.image_hits,8);
  assert.equal(repeat.cache.mix_hits,2);
  const trim=await render('trim',input,'shared',96);
  assert.equal(trim.cache.image_hits,7);
  assert.equal(trim.cache.mix_hits,2);
  const lens=structuredClone(spec);
  lens.cameras.find(c=>c.id==='dupla').lens+=4;
  const changed=await build('lens',lens);
  const result=await render('changed',changed);
  assert.equal(result.cache.image_hits,4);
  assert.equal(result.cache.world_restores,4);
  assert.equal(result.cache.mixes,2);
  assert.equal(result.cache.evaluations,0);
  assert.notEqual(result.files[0].sha256,base.files[0].sha256);
  assert.deepEqual(result.output,(await render('cold',changed,'fresh')).output);
  const light=await build('night',{...spec,lighting:'platform_night_v1'});
  const dark=await render('dark',light);
  assert.equal(dark.cache.world_restores,8);
  assert.equal(dark.cache.images,8);
  assert.deepEqual(dark.output,(await render('nightCold',light,'other')).output);
  const body=await json('tests/fixtures/platform-no.json');
  const refusal=await build('no',{...body,cameras:spec.cameras,lighting:spec.lighting});
  const revised=await render('revised',refusal);
  assert.equal(revised.cache.world_restores,0);
  assert.equal(revised.cache.images,8);
  assert.notEqual(revised.files[0].sha256,base.files[0].sha256);
  const file=join(root,'base-out','scene.mp4');
  const expected={width:960,height:540,fps:24,frames:6};
  await assert.rejects(verifyTimeline(file,{...expected,fps:25}));
  await assert.rejects(verifyTimeline(file,{...expected,width:958}));
  const bytes=await readFile(file);
  await writeFile(join(root,'broken.mp4'),bytes.subarray(0,bytes.length/2));
  await assert.rejects(verifyTimeline(join(root,'broken.mp4'),expected));
  await record('cache',runs);
  if(evidence) for(const [name,report] of Object.entries({base,dark,revised})) {
    const ref=report.shots[0][0];
    const bytes=await readFile(join(root,'shared',ref.key));
    await writeFile(join(evidence,name+'.png'),bytes.subarray(bytes.indexOf(10)+1));
  }
});

test('normal preview stays isolated, capture reopens, seeks and changes cameras',async t=>{
  const {spec,build}=await fixture(t);
  const html=await build('views',spec);
  const browser=await chromium.launch({executablePath:process.env.LOW_POLY_CHROMIUM_PATH,
    args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage({offline:true});
  await page.addInitScript(()=>{window.lowPolySequence=true;});
  const url=pathToFileURL(html);
  await page.goto(url.href);
  await page.waitForFunction(()=>window.lowPolyReady || window.lowPolyError);
  assert.equal(await page.evaluate(()=>typeof window.lowPolySequenceFrame),'undefined');
  url.hash='capture';
  await page.goto(url.href);
  await page.reload();
  await page.waitForFunction(()=>window.lowPolyReady || window.lowPolyError);
  const sample=()=>page.evaluate(()=>{
    const frame=(q,camera)=>window.lowPolySequenceFrame({frame:q,camera:'camera:'+camera});
    const a=frame(95,'dupla'),b=frame(95,'escuta');
    const canvas=document.querySelector('#viewport');
    const initial=canvas.toDataURL();
    frame(70,'chamado');
    const again=frame(95,'escuta');
    const equal=initial===canvas.toDataURL();
    window.lowPolySequenceDispose();
    return [a.evaluations,b.evaluations,again.evaluations,equal,a.pose.lens,b.pose.lens];
  });
  assert.deepEqual(await sample(),[1,0,1,true,40,50]);
  await page.reload();
  await page.waitForFunction(()=>window.lowPolyReady || window.lowPolyError);
  assert.deepEqual(await sample(),[1,0,1,true,40,50]);
});

test('visual order rejects swaps and duplicates only with two decisive matches',()=>{
  const stats=(...values)=>values.map((v,i)=>`n:${i+1} mse_avg:${v} mse_y:1 psnr_avg:40\n`).join('');
  for (const [own,a,b] of [[0,0,0],[3,3,3],[.8,.1,.1],[3,1,3],[2.5,2,2]]) {
    assert.deepEqual(verifyVisualOrder(stats(own,own),stats(a),stats(b),2),[40,40]);
  }
  assert.throws(()=>verifyVisualOrder(stats(10,10),stats(.2),stats(.3),2),/Ordem visual/);
  assert.throws(()=>verifyVisualOrder(stats(.2,35),stats(35),stats(.22),2),/repetição/);
  assert.throws(()=>verifyVisualOrder(stats(35,.2),stats(.22),stats(35),2),/repetição/);
  assert.deepEqual(verifyVisualOrder(stats(.2,1),stats(1),stats(.22),2),[40,40]);
  assert.throws(()=>verifyVisualOrder(stats(10,10),'',stats(.3),2),/incompleta/);
});

test('opening Q1, pass-specific hits at Q95, cold pixels after light and depth edits',async t=>{
  const {root,spec,build}=await fixture(t);
  const results={};
  const base=await build('base',spec);
  async function render(name,input,mode,cache='shared',frame=95) {
    const request={schema:'timeline/1',cache:join(root,cache),width:960,height:540,fps:24,
      clips:[{input,html_sha256:await htmlHash(input),first:frame,last:frame,camera:'dupla'}],map:[{layers:[{index:0,frame}]}],
      depth:mode==='clay',masks:mode==='clay'};
    const path=join(root,'request.json'),out=join(root,name+'-out');
    await writeFile(path,JSON.stringify(request));
    node('render','--sequence',path,'--out',out,'--mode',mode);
    const r=await json(join(out,'render.json'));
    results[name]={cache:r.cache,pixels:[...r.output,...r.auxiliary].map(x=>x.sha256)};
    return results[name];
  }
  const q1=await render('q1',base,'color','shared',1);
  const again=await render('q1warm',base,'color','shared',1);
  assert.equal(q1.cache.opening_evaluations,1);
  assert.equal(q1.cache.evaluations,0);
  assert.equal(again.cache.opening_evaluations,0);
  assert.equal(again.cache.evaluations,0);
  assert.equal(again.cache.image_hits,1);
  assert.deepEqual(again.pixels,q1.pixels);

  async function passes(name,html,cache) {
    const color=await render(name+'Color',html,'color',cache);
    const clay=await render(name+'Clay',html,'clay',cache);
    return {hits:[color.cache.image_hits,clay.cache.image_hits],pixels:[...color.pixels,...clay.pixels]};
  }
  const original=await passes('original',base,'shared');
  for (const [name,change,hits,different] of [
    ['light',{lighting:'platform_night_v1'},[0,2],[0,1]],
    ['invert',{depth:{near:.06,far:210,glass:'surface',invert:true}},[1,2],[2]]
  ]) {
    const input=await build(name,{...spec,...change});
    const warm=await passes(name,input,'shared');
    const cold=await passes(name+'Cold',input,name+'New');
    assert.deepEqual(warm.hits,hits);
    assert.deepEqual(cold.hits,[0,0]);
    assert.deepEqual(warm.pixels,cold.pixels);
    for (const [i,hash] of warm.pixels.entries())
      assert.equal(original.pixels[i]!==hash,different.includes(i),name+' pass '+i);
  }
  await record('pass-keys',results);
});
