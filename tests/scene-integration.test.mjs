import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {build} from 'esbuild';
import {chromium} from 'playwright';
import {readPilot} from '../scripts/ual-pilot.mjs';

const read = file => JSON.parse(readFileSync(file));
const fixture = name => read('tests/fixtures/platform-'+name+'.json');
const executablePath = [process.env.LOW_POLY_CHROMIUM_PATH, chromium.executablePath(),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/chromium'].find(f=>f && existsSync(f));

test('renderer owns its resources, contact attributes and last valid camera sample', async t => {
  const browser = await chromium.launch({executablePath});
  t.after(()=>browser.close());
  const bundle = await build({
    stdin: {resolveDir: process.cwd(), contents: `
      import { createScene, buildScene } from './web/scene.js';
      import { preloadRiders } from './web/rider.js';
      import { Vector3 } from 'three';
      window.engine = { createScene, buildScene, preloadRiders, Vector3 };`},
    define: {__UAL_PILOT__:JSON.stringify((await readPilot()).toString('base64'))},
    bundle:true, write:false, format:'iife', loader:{'.glb':'binary'}, logLevel:'silent',
  });
  const cases = ['tropeco','apoio-em-dupla','apoio-multiplo','marcha-dinamica'].map(name=>{
    const path='examples/'+name+'.json', spec=read(path);
    const solver=spec.fall?'simulate-fall':'simulate-pair';
    const tracks = process.env.SCENE_TEST_TRACKS;
    (spec.fall ?? spec.body_interaction).track = tracks ? read(join(tracks,name+'.json')) :
      JSON.parse(execFileSync(process.execPath,['scripts/'+solver+'.mjs',path],{maxBuffer:12*1024*1024}));
    return spec;
  });
  const page=await browser.newPage({offline:true});
  await page.goto(new URL("./fixtures/platform-cameras.json",import.meta.url).href);
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  const report=await page.evaluate(async ({cases,platforms})=>{
    const {createScene, buildScene, preloadRiders, Vector3} = window.engine;
    const make = spec => createScene(document.createElement('canvas'),spec);
    function resources(view) {
      const counts=new Map(), groups={};
      function watch(item,kind) {
        if(!item || counts.has(item))return;
        counts.set(item,0);
        const group=groups[kind]??={total:0,disposed:0};
        group.total++;
        item.addEventListener('dispose',()=>{counts.set(item,counts.get(item)+1);group.disposed++;});
      }
      view.scene.traverse(n=>{
        if(n.isInstancedMesh)watch(n,'instances');
        if(n.isLight)watch(n,'lights');
        watch(n.shadow?.map,'shadows');
        watch(n.shadow?.map?.depthTexture,'depthTextures');
        watch(n.skeleton?.boneTexture,'bones');
        watch(n.geometry,'geometries');
        for(const m of [n.material].flat())watch(m,'materials');
      });
      return ()=>{
        view.dispose();
        view.dispose();
        return {groups, incorrect:[...counts.values()].filter(n=>n!==1).length, memory:{...view.renderer.info.memory}};
      };
    }
    function skins(view) {
      const meshes=[];
      view.scene.traverse(n=>{if(n.isSkinnedMesh)meshes.push(n);});
      return meshes;
    }
    const p=new Vector3(), r=new Vector3();
    const report={contact:{},lights:{},disposals:[]};
    for(const spec of cases) {
      await preloadRiders(spec);
      const base=buildScene(spec), live=make(spec), second=make(spec);
      const a=skins(base), b=skins(live), other=skins(second);
      const isolated=b.every((m,i)=>m.geometry!==other[i].geometry);
      const finish=resources(live), close=resources(second);
      const rows=[];
      for(let q=1;q<=spec.animation.frames;q++){
        base.draw(q);base.scene.updateMatrixWorld(true);
        live.draw(q);
        let reference=0, rendered=0, delta=0, normals=0, vertices=0;
        for(const [j,m] of a.entries()){
          const n=b[j];
          for(let i=0;i<m.geometry.attributes.position.count;i++){
            m.getVertexPosition(i,p).applyMatrix4(m.matrixWorld);
            n.getVertexPosition(i,r).applyMatrix4(n.matrixWorld);
            reference=Math.max(reference,-p.y);
            rendered=Math.max(rendered,-r.y);
            delta=Math.max(delta,p.distanceTo(r));
            vertices++;
          }
          const u=m.geometry.attributes.normal.array, v=n.geometry.attributes.normal.array;
          for(let i=0;i<u.length;i++)normals=Math.max(normals,Math.abs(u[i]-v[i]));
        }
        rows.push({q,vertices,reference,rendered,delta,normals});
      }
      const image=live.renderer.domElement.toDataURL();
      report.disposals.push(finish());
      second.draw(spec.animation.frames);
      report.contact[spec.name]={isolated,rows,survived:image===second.renderer.domElement.toDataURL()};
      report.disposals.push(close());
    }
    for(const spec of platforms){
      await preloadRiders(spec);
      const v=make(spec), dispose=resources(v);
      v.draw(69,'camera:chamado');
      v.pose(105,'camera:recusa');
      const sample=()=>({pose:v.getCameraPose(),world:v.getEvaluationCounts().world,
        actors:v.getEvaluationCounts().actors, performance:v.getDirectedState('viajante').performance});
      const before=sample();
      v.setWorldLighting('platform_night_v1');
      const after=sample();
      let rejected=false;
      try { v.draw(96,'camera:ausente'); } catch { rejected=true; }
      let restored;
      try { v.setWorldLighting('platform_dusk_v1'); restored=sample(); } catch { restored=null; }
      report.lights[spec.name]={before,after,rejected,restored};
      report.disposals.push(dispose());
    }
    const city={width:320,height:180,preset:'urban_street',objects:[]};
    const first=make(city), second=make(city);
    const image=second.renderer.domElement.toDataURL();
    const close=resources(second);
    report.city=resources(first)();
    second.draw(1);
    report.city.survived=image===second.renderer.domElement.toDataURL();
    report.disposals.push(close());
    return report;
  },{cases,platforms:['yes','no'].map(v=>({...fixture(v),...fixture('cameras')}))});
  if(process.env.SCENE_TEST_REPORT)writeFileSync(process.env.SCENE_TEST_REPORT,JSON.stringify(report,null,2));
  for(const [name,{rows,isolated,survived}] of Object.entries(report.contact)){
    assert.ok(isolated && survived,name);
    assert.equal(rows.length,cases.find(spec=>spec.name===name).animation.frames);
    for(const row of rows){
      assert.ok(row.vertices>0);
      assert.equal(row.delta,0,name+' Q'+row.q);
      assert.equal(row.normals,0,name+' Q'+row.q);
    }
  }
  for(const {before,after,rejected,restored} of Object.values(report.lights)){
    assert.equal(before.pose.lens,85);
    assert.equal(before.pose.source_frame,105);
    assert.deepEqual(before,after);
    assert.ok(rejected);
    assert.deepEqual(before,restored);
  }
  assert.ok(report.city.survived && report.city.groups.instances.total>0);
  for(const item of [report.city,...report.disposals]){
    assert.equal(item.incorrect,0,JSON.stringify(item));
    assert.equal(item.memory.geometries,0);
    assert.ok(item.memory.textures<=1);
  }
});
