import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { readPilot } from '../scripts/ual-pilot.mjs';
import { engine } from '../scripts/node-scene.mjs';
import { measureGestures, summarizeVisibility } from '../web/gesture-visibility.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const load = file => JSON.parse(readFileSync(new URL('../'+file, import.meta.url)));
const platform = id => ({ ...load('tests/fixtures/platform-'+id+'.json'), ...load('tests/fixtures/platform-cameras.json') });
const palms = load('examples/contato-palmas.json');
const hands = palms.objects.map(({id})=>({
  actor:id, event:'palmas', camera:'camera', anchor:'right_hand', visibility:'required', interval:{first:49,last:49},
}));
let browser, page, runtime, folder;
before(async () => {
  runtime = await engine();
  const bundle = await build({ stdin:{ resolveDir:root, contents:`
    import {createScene} from './web/scene.js';
    import {preloadRiders} from './web/rider.js';
    import {silhouetteSeparation} from './web/gesture-visibility.js';
    window.separate=silhouetteSeparation;
    window.openScene=async spec=>{
      window.view?.dispose();
      await preloadRiders(spec);
      window.canvas=document.createElement('canvas');
      window.view=createScene(canvas,spec);
    };` }, bundle:true, write:false, loader:{'.glb':'binary'}, format:'iife',
    define:{ __UAL_PILOT__:JSON.stringify((await readPilot()).toString('base64')) } });
  const executablePath = [process.env.LOW_POLY_CHROMIUM_PATH, chromium.executablePath(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/google-chrome','/usr/bin/chromium']
    .find(p=>p && existsSync(p));
  browser = await chromium.launch({ executablePath, args:['--use-angle=swiftshader','--enable-unsafe-swiftshader'] });
  page = await browser.newPage({offline:true});
  // The offline UAL integrity check requires Web Crypto in a secure context.
  folder = await mkdtemp(join(tmpdir(),'gesture-visibility-'));
  const file = join(folder,'test.html');
  await writeFile(file,'<!doctype html><title>Visibility</title>');
  await page.goto(pathToFileURL(file).href);
  await page.addScriptTag({content:bundle.outputFiles[0].text});
});
after(async () => {
  await browser?.close();
  if (folder) await rm(folder,{recursive:true,force:true});
});

test('UAL contact Q49 • same in-frame wrists, different depth owners and panel', async () => {
  for (const [name,location] of [['front',[0,-2.6,1.32]],['axial',[2.6,0,1.32]],['panel',[0,-2.6,1.32]]]) {
    const spec = {...structuredClone(palms), camera:{location,target:[0,0,1.32],lens:55}};
    const rules = [...hands];
    if (name==='panel') {
      spec.objects.push({id:'panel',kind:'cube',location:[0,-.48,1.12],scale:[.32,.06,.4],color:'#cb7a1a'});
      rules.push({event:'palmas',object:'panel',anchor:'object',camera:'camera',interval:{first:49,last:49}});
    }
    const rows = await page.evaluate(async ({spec,rules})=>{
      await openScene(spec);
      view.draw(49);
      const before=canvas.toDataURL();
      const result=view.readGestureVisibility(rules,{keepMasks:true});
      if (before!==canvas.toDataURL()) throw Error('image changed');
      return result.map(({mask,...r})=>({...r,visible:mask.filter(p=>p===1).length}));
    },{spec,rules});
    for (const r of rows) {
      assert.ok(r.point.x>0 && r.point.x<1 && r.point.y>0 && r.point.y<1);
      assert.equal(r.visible,r.pixels.visible);
      const {inside,visible,self,other,prop,environment}=r.pixels;
      assert.equal(inside,visible+self+other+prop+environment);
      assert.equal(r.artistic,'pending');
    }
    if (name==='front') assert.ok(rows.every(r=>r.status==='passed' && r.visible_fraction>.9));
    if (name==='axial') {
      assert.ok(rows.every(r=>r.status==='failed' && !r.visible && r.mean_gap_m>0));
      assert.deepEqual(rows[0].reasons,['actor_occlusion']);
      assert.deepEqual(rows[1].reasons,['self_occlusion']);
    }
    if (name==='panel') {
      assert.ok(rows.slice(0,2).every(r=>r.reasons.includes('prop_occlusion') && r.blockers[0].id==='panel'));
      assert.equal(rows[2].status,'passed');
    }
  }
});

test('missing image, flat image, tiny projection, absent anchor and wrong camera stay distinct', async () => {
  await runtime.preloadRiders(palms);
  const v=runtime.buildScene(palms);
  v.draw(49); v.scene.updateMatrixWorld(true); v.camera.updateMatrixWorld(true);
  const image=new Uint8Array(v.width*v.height*4).fill(127);
  const read=(rule,rgba)=>measureGestures(v,palms,[rule],{frame:49,camera:'camera',rgba})[0];
  assert.equal(read(hands[0]).status,'inconclusive');
  assert.deepEqual(read(hands[0],image).reasons,['low_contrast']);
  assert.deepEqual(read({...hands[0],anchor:'unknown'},image).reasons,['missing_region']);
  assert.deepEqual(read({...hands[0],camera:'camera:other'},image).reasons,['wrong_camera']);
  v.camera.setFocalLength(10);
  assert.ok(read(hands[0],image).reasons.includes('too_small'));
  v.camera.setFocalLength(.001);
  assert.equal(read(hands[0],image).status,'inconclusive');
});

test('a cut can omit a required gesture deliberately, but never satisfies it by omission', () => {
  const rule=platform('yes').direction.coverage.find(r=>r.anchor==='left_thumb_tip');
  const frames=Array.from({length:11},(_,i)=>({...rule,frame:95+i,format:'wide',status:'passed',reasons:[]}));
  const report=records=>summarizeVisibility(rule,records,{format:'wide'});
  assert.equal(report(frames).status,'passed');
  assert.equal(report(frames.slice(0,-1)).status,'inconclusive');
  assert.equal(report(frames.slice(0,-1)).frames.at(-1).status,'not_run');
  assert.equal(report([...frames,frames[0]]).status,'inconclusive');
  assert.equal(report([]).blocking,true);
  const hidden=frames.slice(0,2).map(r=>({...r,camera:'camera:chamado',status:'failed',reasons:['out_of_frame']}));
  const cut=summarizeVisibility(rule,[...frames,...hidden],{
    format:'wide',cameraAt:q=>q<=96?'camera:chamado':rule.camera,delayedUntil:96,
  });
  assert.equal(cut.status,'failed');
  assert.equal(cut.blocking,true);
  assert.deepEqual(cut.frames.filter(r=>r.intentional_delay).map(r=>r.frame),[95,96]);
  assert.equal(summarizeVisibility({...rule,visibility:'preferred'},[]).blocking,false);
});

test('the numeric choreography review leaves coverage explicitly unmeasured', async () => {
  const spec=platform('yes');
  await runtime.preloadRiders(spec);
  const report=runtime.auditChoreography(runtime.buildScene(spec),spec);
  assert.equal(report.gesture_visibility.length,spec.direction.coverage.length);
  assert.ok(report.gesture_visibility.every(r=>r.status==='not_run' && r.artistic==='pending'));
  const before=structuredClone(spec.direction.coverage);
  report.gesture_visibility[0].interval.first=1;
  assert.deepEqual(spec.direction.coverage,before);
});

test('platform • pose-only seeks invalidate pixels, crop loses the thumb, portrait recovers the entire window', async () => {
  for (const portrait of [false,true]) {
    const spec={...platform('yes'),width:portrait?324:1024,height:576};
    if (portrait) Object.assign(spec.cameras.find(c=>c.id==='escuta'),{target:[-.56,-.37,1.28],lens:54});
    const results=await page.evaluate(async spec=>{
      await openScene(spec);
      const rule=spec.direction.coverage.find(r=>r.anchor==='left_thumb_tip');
      const key='camera:escuta',rules=[rule,{...rule,anchor:'left_hand'}].map(r=>({...r,camera:key}));
      view.pose(95,key);
      const stale=view.readGestureVisibility(rules);
      const rows=[];
      for (let q=95;q<=105;q++) {
        view.draw(q,key);
        const state=()=>JSON.stringify([view.getCameraPose(),view.camera.projectionMatrix.elements,
          view.camera.matrixWorld.elements,view.getEvaluationCounts(),canvas.toDataURL()]);
        const before=state();
        const full=view.readGestureVisibility(rules);
        const crop=spec.width===1024?view.readGestureVisibility(rules,{cropWidth:324}):null;
        if (before!==state()) throw Error('measurement changed the shot');
        rows.push({q,full,crop});
      }
      view.setViewMode('depth');
      return {stale,rows,depth:view.readGestureVisibility(rules)};
    },spec);
    assert.ok([...results.stale,...results.depth].every(r=>r.status==='inconclusive' && r.reasons.includes('missing_image')));
    for (const {q,full,crop} of results.rows) {
      assert.ok(full.every(r=>r.status==='passed' && r.frame===q && r.source_frame===q),JSON.stringify(full));
      if (crop) {
        assert.ok(crop[0].reasons.includes('out_of_frame'));
        assert.ok(Math.abs((full[0].point.x*1024-350)/324-crop[0].point.x)<1e-9);
      }
    }
  }
});

test('crossing policy and oblique departure • near-plane clipping keeps shared vertices intact',async ()=>{
  const spec=platform('no');
  spec.cameras.find(c=>c.id==='geral').location[0]=-5.65;
  const results=await page.evaluate(async spec=>{
    await openScene(spec);
    const key='camera:geral';
    const rules=['viajante','parceiro'].map(actor=>({actor,event:'saida',anchor:'body',camera:key,interval:{first:210,last:236}}));
    return [210,236].map(q=>{
      view.draw(q,key);
      const masks=view.readGestureVisibility(rules,{keepMasks:true});
      return [separate(...masks),separate(...masks,{allowOverlap:true})];
    });
  },spec);
  assert.ok(results[0][0].overlap>0);
  assert.equal(results[0][0].status,'failed');
  assert.equal(results[0][1].status,'passed');
  assert.equal(results[1][0].overlap,0);
  assert.equal(results[1][0].status,'passed');
});

test('simultaneous thumb windows • native coverage and report ownership survive reversed order', async () => {
  for (const q of [95,98]) for (const reverse of [false,true]) {
    const spec=platform('yes');
    const long={...spec.direction.coverage.find(r=>r.anchor==='left_thumb_tip'),visibility:'preferred'};
    const short={...long,visibility:'required',interval:{first:q,last:q}};
    spec.direction.coverage=reverse?[short,long]:[long,short];
    const {rows,next,source}=await page.evaluate(async ({spec,q})=>{
      await openScene(spec);
      view.pose(q);
      const stale=view.readGestureVisibility();
      for (const r of stale) r.interval.last=1;
      view.draw(q);
      const rows=view.readGestureVisibility();
      const snapshot=structuredClone(rows);
      for (const r of rows) r.interval.first=q+1;
      return {rows:snapshot,next:view.readGestureVisibility(),source:spec.direction.coverage};
    },{spec,q});
    assert.deepEqual(source,spec.direction.coverage);
    assert.equal(rows.length,2);
    assert.deepEqual(next,rows);
    const measured=rows.find(r=>r.visibility==='required');
    assert.equal(measured.pixels.visible,q===95?13:11);
    const report=records=>summarizeVisibility(short,records);
    const result=report(rows),expected=structuredClone(result);
    assert.equal(result.status,q===95?'passed':'failed');
    assert.equal(result.blocking,q===98);
    assert.deepEqual(result.frames[0].reasons,q===95?[]:['too_small']);
    result.interval.last=1;
    result.frames[0].point.x=-99;
    result.frames[0].reasons.push('test');
    assert.equal(short.interval.last,q);
    assert.deepEqual(rows,next);
    assert.deepEqual(report(rows),expected);
    const duplicate=report([...rows,structuredClone(measured)]);
    assert.equal(duplicate.status,'inconclusive');
    assert.deepEqual(duplicate.frames[0].reasons,['ambiguous_sample']);
    const missing=report(rows.filter(r=>r.visibility==='preferred'));
    assert.equal(missing.status,'not_run');
    assert.deepEqual(missing.frames[0].reasons,['missing_sample']);
  }
});

test('a hand subwindow reuses wider measurements only when no exact obligation exists', async () => {
  const spec=platform('yes'), camera='camera:escuta';
  const rule={actor:'viajante',anchor:'left_hand',event:'resposta',camera,visibility:'preferred',interval:{first:85,last:105}};
  const rows=await page.evaluate(async ({spec,rule})=>{
    await openScene(spec);
    const rows=[];
    for (let q=85;q<=105;q++) {
      view.draw(q,rule.camera);
      rows.push(...view.readGestureVisibility([rule]));
    }
    return rows;
  },{spec,rule});
  const sub={...rule,interval:{first:95,last:105}};
  const report=summarizeVisibility(sub,rows);
  assert.equal(report.status,'passed');
  assert.deepEqual(report.frames.map(r=>r.frame),Array.from({length:11},(_,i)=>95+i));
  const exact=rows.slice(10).map(r=>({...r,interval:sub.interval}));
  assert.deepEqual(summarizeVisibility(sub,[...rows,...exact]),report);
  const incomplete=summarizeVisibility(sub,[...exact.slice(1),...rows]);
  assert.equal(incomplete.frames[0].status,'not_run');
  assert.equal(incomplete.status,'inconclusive');
});

test('coplanar owners are ambiguous regardless of draw order, offsets agree with Chromium', async () => {
  for (const reverse of [false,true]) for (const offset of [0,.05,-.05]) {
    const spec={name:'teste',preset:'studio',width:480,height:270,lighting:'clay',
      camera:{location:[0,-3,1.3],target:[0,0,1.3],lens:45},objects:[
        {id:'placa',kind:'cube',location:[0,0,1],scale:[.8,.25,.6],color:'#ff0000'},
        {id:'tampa',kind:'cube',location:[0,offset-.0625,1],scale:[.8,.125,.6],color:'#0000ff'},
      ]};
    if (reverse) spec.objects.reverse();
    const {pixel,rows}=await page.evaluate(async spec=>{
      await openScene(spec);
      const rules=spec.objects.map(o=>({object:o.id,anchor:'object',event:'controle',camera:'camera',interval:{first:1,last:1}}));
      const rows=view.readGestureVisibility(rules,{keepMasks:true}).map(({mask,...r})=>({...r,center:mask[135*480+240]}));
      const gl=view.renderer.getContext(),pixel=new Uint8Array(4);
      gl.readPixels(240,135,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);
      return {pixel:[...pixel],rows};
    },spec);
    if (!offset) {
      assert.ok(rows.every(r=>r.status==='inconclusive' && r.reasons.includes('ambiguous_depth') &&
        r.pixels.ambiguous===r.pixels.inside && r.center===6));
    } else {
      const winner=offset>0?'placa':'tampa';
      assert.equal(pixel[0]>pixel[2]?'placa':'tampa',winner);
      assert.deepEqual(rows.filter(r=>r.status==='passed').map(r=>r.object),[winner]);
      assert.deepEqual(rows.find(r=>r.object!==winner).reasons,['prop_occlusion']);
    }
  }
});

test('a permitted crossing still requires 400 visible pixels after credit for the partner',async ()=>{
  const spec={...platform('yes'),width:1024,height:576};
  const departure=spec.cameras.find(c=>c.id==='geral');
  departure.location[0]=-5.65;
  departure.lens=10.87;
  const {pair,actor}=await page.evaluate(async spec=>{
    await openScene(spec);
    const camera='camera:geral';
    view.draw(210,camera);
    const rules=['viajante','parceiro'].map(actor=>({actor,anchor:'body',event:'saida',interval:{first:202,last:236},camera}));
    const rows=view.readGestureVisibility(rules,{keepMasks:true});
    const {mask,...actor}=rows[1];
    return {pair:separate(...rows,{allowOverlap:true}),actor};
  },spec);
  assert.equal(actor.pixels.visible+actor.blockers.find(b=>b.id==='viajante').pixels,396);
  assert.equal(actor.blockers.find(b=>b.id==='travessa').pixels,4);
  assert.equal(pair.status,'failed');
  assert.ok(pair.reasons.includes('too_small') && pair.reasons.includes('prop_occlusion'));
});

test('crossing credit tests the pixel floor on both sides of 50% without changing either actor', async () => {
  for (const [lens,x,cases] of [
    [11,-5.65,[[211,171,229],[212,205,190]]],
    [12,-5.65,[[211,204,272],[212,248,230]]],
    [13,-5.65,[[211,244,318],[212,286,269]]],
    [12,-6.45,[[210,230,205],[211,251,174],[212,283,139]]],
  ]) {
    const spec={...platform('yes'),width:1024,height:576};
    const departure=spec.cameras.find(c=>c.id==='geral');
    departure.location[0]=x;
    departure.lens=lens;
    const results=await page.evaluate(async ({spec,cases})=>{
      await openScene(spec);
      const camera='camera:geral';
      const rules=['viajante','parceiro'].map(actor=>({actor,anchor:'body',event:'saida',interval:{first:202,last:236},camera}));
      return cases.map(([q])=>{
        view.draw(q,camera);
        const rows=view.readGestureVisibility(rules,{keepMasks:true});
        const snapshot=()=>rows.map(({mask,...r})=>structuredClone(r));
        const before=snapshot();
        const allowed=separate(...rows,{allowOverlap:true});
        const strict=separate(...rows);
        return {before,after:snapshot(),allowed,strict};
      });
    },{spec,cases});
    for (const [i,[q,visible,credit]] of cases.entries()) {
      const {before,after,allowed,strict}=results[i], actor=before[1];
      assert.deepEqual(after,before);
      assert.equal(actor.status,'failed');
      assert.equal(actor.pixels.visible,visible);
      assert.equal(actor.blockers.find(b=>b.id==='viajante').pixels,credit);
      assert.ok((visible+credit)/actor.pixels.inside>=actor.limits.min_visible);
      if (q===212 || x===-6.45) assert.deepEqual(actor.reasons,['too_small']);
      assert.equal(strict.status,'failed');
      assert.ok(strict.reasons.includes('overlap'));
      assert.equal(allowed.status,visible+credit>=400?'passed':'failed');
      if (visible+credit<400) assert.ok(allowed.reasons.includes('too_small') && allowed.reasons.includes('prop_occlusion'));
    }
  }
});
