// Offline proof A. The linear control and the candidate are independent scenes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { engine } from './node-scene.mjs';
import { inventory, measure, variants } from './measure-ual.mjs';
import { capture } from './capture-continuity.mjs';
import { footSide, owner, skins } from '../web/ual-rig.js';
import { execFile } from 'node:child_process';
import { chromium } from 'playwright';

const fixture = 'tests/fixtures/ual-stop-24.json';
const read = async file => JSON.parse(await readFile(file));
const save = (file, value) => writeFile(file, JSON.stringify(value) + '\n', { flag: 'wx' });
const sha = data => createHash('sha256').update(data).digest('hex');

export function cases(base) {
  const rows = [];
  for (const fps of [24,16,25,60]) {
    for (const template of variants(base)) {
      // Cross IDs on the odd rate, and exercise both assignments at 24.
      const [body] = template.objects;
      const crossed = (body.actor.model === 'universal_female') !== (body.id === 'atriz');
      if (fps !== 24 && crossed !== (fps === 25)) continue;
      for (const curve of ['linear','smooth']) {
        const scene = structuredClone(template);
        const [actor] = scene.objects;
        const { id } = actor;
        const frames = 8 * fps, stop = 3 * fps + 1, start = 5 * fps + 1;
        scene.animation = { fps, frames };
        scene.direction = { version:'direction/1', performances:[{actor:id, root:'trajectory'}] };
        actor.interpolation = curve;
        const [arrival, departure, last] = actor.keyframes;
        arrival.frame = stop;
        departure.frame = start;
        last.frame = frames;
        if (fps !== 24) last.location[0] = 1.30 * (3 - 1 / fps);
        if (curve === 'smooth') {
          // At 25 fps choose symmetric 13-frame flanks, never move the hold.
          const flank = Math.round(fps / 2);
          actor.keyframes = [
            {frame:stop-flank, location:[-.36,0,0]}, arrival, departure,
            {frame:start+flank, location:[.36,0,0]}, last,
          ];
        }
        const key = actor.actor.model + '-' + id;
        rows.push({ name:[fps,curve,key].join('-'), key, fps, curve, scene });
      }
    }
  }
  return rows;
}

// Reverse order in the second pass and alternate the uninstrumented browser.
export async function collect(out, rows, passes) {
  await mkdir(out, {recursive:true});
  assert.deepEqual(await readdir(out), [], 'Refusing to overwrite evidence');
  const env = await inventory(fixture);
  for (const file of ['scripts/prove-ual-stop.mjs','scripts/capture-continuity.mjs']) {
    env.hashes[file] = sha(await readFile(file));
  }
  await save(join(out,'environment.json'),env);
  await mkdir(join(out,'without-rss'));
  const results = [];
  for (let pass = 1; pass <= passes; pass++) {
    const runtime = await engine();
    for (const row of pass % 2 ? rows : rows.toReversed()) {
      const name = row.name + '-' + pass;
      const dir = join(out,name);
      console.log(new Date().toISOString(),name);
      const result = await measure(dir,row.scene,runtime,join(out,'without-rss',name),results.length % 2 === 0);
      await save(join(dir,'result.json'),result);
      const first = results.find(r => r.case === row.name);
      if (first) {
        assert.equal(result.samplesSha256,first.samplesSha256,name);
        assert.equal(result.monitorSha256,first.monitorSha256,name);
        assert.equal(result.comparison.rgbSha256,first.comparison.rgbSha256,name);
      }
      results.push({case:row.name,pass,...result});
      console.log(JSON.stringify({name,costs:result.costs,control:result.withoutRss}));
    }
  }
  await save(join(out,'summary.json'),results);
  for (const [path,hash] of Object.entries(env.hashes)) {
    assert.equal(sha(await readFile(path)),hash,'Changed during measurement: '+path);
  }
  return results;
}

const run = promisify(execFile);
const distance = (a,b) => Math.hypot(...a.map((x,i) => x-b[i]));
const maxAt = (table, key, value, q, details = {}) => {
  assert.ok(Number.isFinite(value),key);
  if (!table[key] || value > table[key].value) table[key] = {value,q,...details};
};

// World matrices include rotation, even when joint origins happen to coincide.
function snapshot(view, id) {
  view.scene.updateMatrixWorld(true);
  const bones = {};
  view.getSceneObject(id).traverse(b => {
    if (b.isBone) bones[b.name] = b.matrixWorld.toArray();
  });
  assert.equal(Object.keys(bones).length,65);
  const {phase,seconds,transition:{beat,weight,feet}} = view.getDirectedState(id);
  return {bones,phase,seconds,beat,weight,feet:feet.map(f => [f.side,f.state,f.point.part,f.point.index])};
}

export function comparePose(expected, actual) {
  assert.deepEqual(actual.feet,expected.feet);
  let error = 0;
  for (const key of ['beat','weight','seconds','phase']) {
    assert.ok(Math.abs(actual[key] - expected[key]) <= 1e-8,key);
  }
  for (const [name,m] of Object.entries(expected.bones)) {
    const n = actual.bones[name];
    assert.equal(n.length,16);
    for (let i = 0; i < 16; i++) error = Math.max(error, Math.abs(m[i]-n[i]));
  }
  assert.ok(error <= 1e-6,'matrix deviation ' + error);
  return error;
}

function detailCamera(actor) {
  const follow = ([x]) => ({location:[x+.35,-2.8,.53],target:[x,0,.36]});
  return {id:'feet',name:'Pés',lens:48,roll:0,interpolation:actor.interpolation,
    ...follow(actor.location),keyframes:actor.keyframes.map(k => ({frame:k.frame,...follow(k.location)}))};
}

// Invert the evaluator's actual (non-uniform) clock. Strike, plant, release
// and lift occur at these offsets in alternate half-cycles.
function boundaries(at, frames, windows) {
  const [,stop,start] = windows[0];
  const edges = new Set([...windows.flat(),stop+.01,start-.01]);
  const first = at(1).beat, last = at(frames).beat;
  for (let n = Math.floor(first)-1; n <= last; n++) {
    for (const offset of [0,.25,.47,1.08]) {
      const beat = n + offset;
      if (beat <= first || beat >= last) continue;
      let a = 1, b = frames;
      for (let i = 0; i < 40; i++) {
        const m = (a+b)/2;
        if (at(m).beat < beat) a = m;
        else b = m;
      }
      if (![...edges].some(q => Math.abs(q-a) < 1e-6)) edges.add((a+b)/2);
    }
  }
  return [...edges].sort((a,b) => a-b);
}

export async function inspect(runtime, scene) {
  const {fps,frames} = scene.animation, [actor] = scene.objects;
  const {id} = actor, stop = 3*fps+1, start = 5*fps+1;
  const camera = detailCamera(actor);
  await runtime.preloadRiders(scene);
  const view = runtime.buildScene({...scene,cameras:[camera]});
  const root = view.getSceneObject(id), meshes = skins(root), bones = [];
  root.traverse(b => { if (b.isBone) bones.push(b); });
  assert.equal(bones.length,65);
  const vertices = [];
  for (const [part,mesh] of meshes.entries()) {
    for (let index = 0; index < mesh.geometry.attributes.position.count; index++) {
      const side = footSide(owner(mesh,index));
      if (side) vertices.push({part,index,side});
    }
  }
  assert.ok(vertices.length);
  const p = new runtime.THREE.Vector3();
  function vertex({part,index}) {
    const mesh = meshes[part];
    return mesh.getVertexPosition(index,p).applyMatrix4(mesh.matrixWorld);
  }
  function at(q, key) {
    view.draw(q,key);
    view.scene.updateMatrixWorld(true);
    return view.getDirectedState(id).transition;
  }
  const {windows,issues} = at(1);
  assert.deepEqual(windows,[[stop-.48*fps,stop,start,start+.48*fps]]);
  assert.deepEqual(issues.map(i => i.frame),actor.interpolation === 'linear' ? [stop,start] : []);
  const max = {}, limits = [];
  const origins = () => Object.fromEntries(bones.map(b => [b.name,b.matrixWorld.elements.slice(12,15)]));
  for (const q of boundaries(at,frames,windows)) {
    const e = .00001;
    function side(frame) {
      at(frame);
      return {x:root.position.x,points:origins()};
    }
    const a = side(q-e), b = side(q+e), mid = side(q);
    const speeds = (x,y,z) => [(y-x)*fps/e,(z-y)*fps/e];
    const mm = {};
    for (const name of Object.keys(a.points)) {
      mm[name] = 1000*distance(a.points[name],b.points[name]);
      maxAt(max,'boneMm',mm[name],q,{name});
    }
    limits.push({q,mm,rootVX:speeds(a.x,mid.x,b.x),
      pelvisVX:speeds(a.points.pelvis[0],mid.points.pelvis[0],b.points.pelvis[0])});
  }

  const poses = {}, trace = [], plants = [], anchors = {}, lengths = {}, steps = [];
  const matrices = createHash('sha256'), phases = createHash('sha256');
  let pause = 0, previous, margin = Infinity;
  for (let tick = 0; tick <= (frames-1)*8; tick++) {
    const q = 1+tick/8, t = at(q), x = root.position.x;
    assert.deepEqual(t.issues,issues);
    matrices.update(JSON.stringify(bones.map(b => b.matrixWorld.elements)));
    phases.update(JSON.stringify([Math.round(t.beat*1e9),t.weight]));
    if (q >= stop && q <= start) {
      assert.equal(root.position.length(),0);
      assert.equal(t.weight,0);
      assert.deepEqual(t.feet.map(f => f.state),['plant','plant']);
      pause++;
    }
    if (q === 1) assert.equal(x,-3.9);
    if (q === frames) assert.ok(Math.abs(x-1.30*(3-1/fps)) < 1e-10);
    if (q === start+1) assert.ok(x > 0);
    if (q === stop-1) assert.ok(x < 0);
    if (actor.interpolation === 'linear') {
      const expected = 1.30*(Math.min(0,q-stop)+Math.max(0,q-start))/fps;
      assert.ok(Math.abs(x-expected) < 1e-10,'linear mark Q'+q);
    }
    const vx = previous ? (x-previous.x)*8*fps : 0;
    maxAt(max,'speed',vx,q);
    const integer = Number.isInteger(q);
    if (integer) {
      poses[q] = snapshot(view,id);
      assert.equal(poses[q].seconds,(q-1)/fps);
    }
    const points = origins();
    const foot = {};
    for (const f of t.feet) {
      const {side,state,point} = f;
      const {part,index} = point;
      const [px,y,z] = vertex(point).toArray();
      assert.equal(footSide(owner(meshes[part],index)),side);
      assert.ok(distance([px,y,z],point.position) < 1e-6);
      assert.ok(['plant','roll','swing'].includes(state));
      maxAt(max,'ikMm',1000*f.residual,q,{side});
      if (state === 'plant') {
        if (!anchors[side]) {
          anchors[side] = {side,part,index,q,px,z};
          plants.push(anchors[side]);
        }
        const a = anchors[side];
        assert.equal(a.index,index);
        assert.equal(a.part,part);
        a.end = q;
        maxAt(max,'driftMm',1000*Math.hypot(px-a.px,z-a.z),q,{side,part,index,from:a.q});
        maxAt(max,'gapMm',1000*Math.abs(y),q,{side,part,index});
      } else delete anchors[side];
      if (previous?.foot[side].state === 'swing' && state === 'roll') {
        steps.push({side,q,seconds:(q-1)/fps,x});
      }
      foot[side] = {state,part,index,position:[px,y,z]};
      const suffix = '_'+side.toLowerCase();
      const hip = points['thigh'+suffix], knee = points['calf'+suffix], ankle = points['foot'+suffix];
      const thigh = distance(hip,knee), calf = distance(knee,ankle);
      for (const [joint,len] of Object.entries({thigh,calf})) {
        const name = joint+suffix;
        lengths[name] ??= len;
        maxAt(max,'lengthChangeMm',1000*Math.abs(lengths[name]-len),q,{name});
      }
      maxAt(max,'extensionRatio',distance(hip,ankle)/(thigh+calf),q,{side});
    }
    // Check the full projected skin of both feet, not only the ankle pivots.
    function checkSkin(detail) {
      if (integer) view.camera.updateMatrixWorld();
      let low = Infinity, worst;
      for (const v of vertices) {
        const pos = vertex(v);
        if (pos.y < low) { low = pos.y; worst = v; }
        if (integer) {
          pos.project(view.camera);
          assert.ok(Math.abs(pos.z) < 1);
          margin = Math.min(margin,(1-Math.abs(pos.x))*scene.width/2,(1-Math.abs(pos.y))*scene.height/2);
        }
      }
      if (!detail) maxAt(max,'depthMm',Math.max(0,-1000*low),q,worst);
    }
    checkSkin(false);
    if (integer) {
      at(q,'camera:feet');
      assert.equal(view.camera.getFocalLength().toFixed(2),'48.00');
      maxAt(max,'switch',comparePose(poses[q],snapshot(view,id)),q);
      checkSkin(true);
    }
    previous = {q,seconds:(q-1)/fps,x,vx,beat:t.beat,weight:t.weight,foot,
      pelvis:points.pelvis,knees:[points.calf_l,points.calf_r],wrists:[points.hand_l,points.hand_r]};
    trace.push(previous);
  }
  for (let q = frames; q >= 1; q--) {
    at(q,q%2 ? 'camera:feet' : 'camera');
    maxAt(max,'seek',comparePose(poses[q],snapshot(view,id)),q);
  }
  const following = steps.filter(s => s.q > start);
  const summary = {windows,issues,max,pause,plants,steps,lengths,margin,vertices:vertices.length,
    firstTwo:following.slice(0,2),boundaries:limits.length,
    poses:matrices.digest('hex'),phases:phases.digest('hex')};
  return {summary,limits,trace,poses,camera};
}

export function checkMotion({max,pause,firstTwo,margin},fps) {
  for (const [key,limit] of Object.entries({boneMm:1,depthMm:3,driftMm:10,gapMm:3,ikMm:.01,lengthChangeMm:.01})) {
    assert.ok(max[key].value <= limit,JSON.stringify({key,limit,...max[key]}));
  }
  assert.ok(margin > 0,'Foot outside frame');
  assert.equal(pause,16*fps+1);
  assert.equal(firstTwo.length,2);
  assert.notEqual(firstTwo[0].side,firstTwo[1].side);
}

// Reopen a copy of the measured bundle, exposing only the viewer handle and
// adding the foot camera. Identical lateral PNGs tie this probe to the original
// UI and to the matched-codec video. Never modify the measured HTML on disk.
export async function film(browser, scene, data, source, dest) {
  const {fps,frames} = scene.animation, [{id}] = scene.objects;
  const input = await readFile(join(source,'scene.html'),'utf8');
  const spec = /(<script id="scene-spec" type="application\/json">)([^<]+)(<\/script>)/;
  const viewer = /window\.lowPolyGetViewMode=([\w$]+)\.getViewMode/;
  assert.deepEqual(JSON.parse(input.match(spec)[2]),scene);
  assert.ok(viewer.test(input),'Update viewer probe for this preview build');
  const bundle = input.replace(spec,(_,a,b,c) => a+JSON.stringify({...scene,cameras:[data.camera]})+c)
    .replace(viewer,'window.proofViewer=$1,$&');
  const monitor = await read(join(source,'monitor.json'));
  const samples = await read(join(source,'samples.json'));
  const folder = join(dest,'feet');
  await mkdir(folder);
  const page = await browser.newPage({viewport:{width:1040,height:760}});
  const report = {htmlSha256:sha(input),probeSha256:sha(bundle),lateral:[],detail:[],max:{}};
  try {
    await page.setContent(bundle);
    await page.waitForFunction(() => window.lowPolyReady || window.lowPolyError);
    assert.equal(await page.evaluate(() => window.lowPolyError),undefined);
    for (let q = 1; q <= frames; q++) {
      const result = await page.evaluate(({q,id}) => {
        const view = window.proofViewer, canvas = document.querySelector('#viewport');
        const png = () => canvas.toDataURL('image/png').split(',')[1];
        function pose() {
          view.scene.updateMatrixWorld(true);
          const bones = {};
          view.getSceneObject(id).traverse(b => { if (b.isBone) bones[b.name] = b.matrixWorld.toArray(); });
          const {phase,seconds,transition:{beat,weight,feet}} = view.getDirectedState(id);
          return {bones,phase,seconds,beat,weight,feet:feet.map(f => [f.side,f.state,f.point.part,f.point.index])};
        }
        window.lowPolyDrawFrame(q);
        const lateral = png(), a = pose();
        view.draw(q,'camera:feet');
        const detail = png(), b = pose();
        return {a,b,lateral,detail};
      },{q,id});
      const original = data.poses[q];
      maxAt(report.max,'monitor',comparePose(original,result.a),q);
      maxAt(report.max,'switch',comparePose(original,result.b),q);
      for (const [name,xyz] of Object.entries(samples.samples[q].bones)) {
        const actual = result.a.bones[name].slice(12,15);
        maxAt(report.max,'sampleMetres',distance(xyz,actual),q,{name});
      }
      const hash = sha(Buffer.from(result.lateral,'base64'));
      const png = Buffer.from(result.detail,'base64');
      assert.equal(hash,monitor.hashes[q],'Lateral mismatch Q'+q);
      assert.notEqual(sha(png),hash);
      report.lateral.push(hash);
      report.detail.push(sha(png));
      await writeFile(join(folder,q+'.png'),png,{flag:'wx'});
    }
  } finally { await page.close(); }
  assert.ok(report.max.sampleMetres.value < 1e-6);
  const ffmpeg = process.env.LOW_POLY_FFMPEG || 'ffmpeg';
  const ffprobe = process.env.LOW_POLY_FFPROBE || 'ffprobe';
  const movie = join(dest,'views.mp4');
  await run(ffmpeg,['-v','error','-nostdin','-framerate',String(fps),'-start_number','1',
    '-i',join(source,'monitor','%d.png'),'-framerate',String(fps),'-start_number','1',
    '-i',join(folder,'%d.png'),'-filter_complex','vstack','-c:v','libx264','-crf','14','-pix_fmt','yuv420p',movie]);
  const {stdout} = await run(ffprobe,['-v','error','-count_frames','-show_entries',
    'stream=width,height,nb_read_frames,avg_frame_rate,duration','-of','json',movie]);
  const [video] = JSON.parse(stdout).streams;
  assert.equal(Number(video.nb_read_frames),frames);
  assert.equal(video.avg_frame_rate,fps+'/1');
  assert.equal(Number(video.duration),8);
  return {...report,video};
}

export async function openBrowser() {
  return chromium.launch({executablePath:process.env.LOW_POLY_CHROMIUM_PATH,
    args:['--use-angle=swiftshader','--enable-unsafe-swiftshader','--disable-dev-shm-usage']});
}

// Keep each captured scene even if the player rejects it. Check the entire
// returned motion (the production capture caps a continuation at 240 frames).
export async function resume(runtime, scene, poses, dir) {
  const {fps,frames} = scene.animation, [{id}] = scene.objects;
  const results = [];
  for (const cut of [3*fps+1-Math.round(fps/4),5*fps+1+Math.round(fps/4)]) {
    const record = {cut,max:{}};
    try {
      assert.ok(poses[cut].weight > 0 && poses[cut].weight < 1);
      const result = await capture(scene,cut,'video','motion',runtime);
      await save(join(dir,'capture-'+cut+'.json'),result);
      const copy = await read(join(dir,'capture-'+cut+'.json'));
      const n = Math.min(240,frames-cut+1);
      assert.equal(copy.scene.animation.frames,n);
      await runtime.preloadRiders(copy.scene);
      const view = runtime.buildScene(copy.scene);
      for (let i = 0; i < n; i++) {
        view.draw(i+1);
        maxAt(record.max,'continuation',comparePose(poses[cut+i],snapshot(view,id)),cut+i);
      }
      record.compared = n;
    } catch (e) { record.error = e.message; }
    results.push(record);
  }
  await save(join(dir,'continuity.json'),results);
  return results;
}

function costs({costs:c,withoutRss:w}) {
  return {build:c.build_ms,open:w.open_ms,seekMedian:w.seek_ms.median,seekP95:w.seek_ms.p95,
    frameMedian:w.frame_ms.median,frameP95:w.frame_ms.p95,export:c.export_ms,exportP95:c.export_p95_ms,
    rssKiB:c.peak_rss_KiB,htmlBytes:c.html_bytes,mp4Bytes:c.mp4_bytes,evidenceBytes:c.evidence_bytes_before_logs};
}

export function compareCosts(rows, budget) {
  assert.equal(rows.length,2);
  const [a,b] = rows.map(costs);
  const report = {};
  for (const [metric,x] of Object.entries(a)) {
    const y = b[metric], median = (x+y)/2;
    assert.ok([x,y].every(v => Number.isFinite(v) && v > 0),metric);
    const item = {first:x,second:y,median,spreadPct:100*(Math.max(x,y)/Math.min(x,y)-1)};
    if (budget) {
      const ref = budget[metric];
      assert.ok(ref.median > 0 && ref.alertAbove > ref.median,metric);
      Object.assign(item,{reference:ref.median,limit:ref.alertAbove,deltaPct:100*(median/ref.median-1),
        alert:median > ref.alertAbove,referenceSpreadPct:ref.spreadPct});
    }
    report[metric] = item;
  }
  return report;
}

async function main() {
  const {values:{out}} = parseArgs({options:{out:{type:'string'}}});
  if (!out) throw Error('Use --out EMPTY_DIR. Optional UAL_BUDGET_03 points to orcamentos-03.json.');
  await mkdir(out,{recursive:true});
  assert.deepEqual(await readdir(out),[],'Refusing to overwrite evidence');
  const budget = process.env.UAL_BUDGET_03 ? await read(process.env.UAL_BUDGET_03) : null;
  if (budget) await save(join(out,'budget.json'),budget);
  const rows = cases(await read(fixture));
  const paired = await collect(join(out,'paired'),rows.filter(r => r.fps === 24),2);
  const other = await collect(join(out,'other'),rows.filter(r => r.fps !== 24),1);
  const runtime = await engine(), matrix = [], failures = [];
  const browser = await openBrowser();
  try {
    for (const {name,scene,curve,fps,key} of rows) {
      const dest = join(out,name), source = join(out,fps === 24 ? 'paired' : 'other',name+'-1');
      await mkdir(dest);
      const row = {name,curve,fps,key,visual:curve === 'linear' ? 'rejected: speed discontinuity' : 'pending'};
      matrix.push(row);
      try {
        const samples = (fps === 24 ? paired : other).filter(r => r.case === name);
        if (budget && fps === 24) assert.ok(budget[key],key);
        row.costs = fps === 24 ? compareCosts(samples,budget?.[key]) : costs(samples[0]);
        row.rgb = samples.map(s => s.comparison);
        const data = await inspect(runtime,scene);
        row.motion = data.summary;
        await save(join(dest,'motion.json'),data);
        row.cuts = await resume(runtime,scene,data.poses,dest);
        const result = await film(browser,scene,data,source,dest);
        await save(join(dest,'probe.json'),result);
        row.monitor = result.max;
        checkMotion(row.motion,fps);
        assert.ok(row.cuts.every(c => !c.error),JSON.stringify(row.cuts));
      } catch (e) {
        row.error = e.message;
        failures.push(name);
      }
      await save(join(dest,'summary.json'),row);
      console.log(name,row.error ?? 'measured');
    }
  } finally { await browser.close(); }
  await save(join(out,'matrix.json'),matrix);
  assert.deepEqual(failures,[],'See matrix.json for blocked cases');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
