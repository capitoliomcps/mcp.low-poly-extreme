import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { chromium } from 'playwright';

async function connect(t, staged=false) {
  const root = await mkdtemp(join(tmpdir(), 'extreme-assets-'));
  t.after(() => rm(root, { recursive:true, force:true }));
  const client = new Client({name:'test', version:'1'});
  const launcher = fileURLToPath(new URL('../scripts/run-local.sh', import.meta.url));
  // Only the experimental test changes the baker, inside its own MCP process.
  const transport=staged ? {
    command:process.env.LOW_POLY_PYTHON || 'python3',
    cwd:fileURLToPath(new URL('../',import.meta.url)),
    args:['-c',`import server
original=server.run_node
server.run_node=lambda script,*args,**kw: original('../tests/bake-staged-kneel.mjs' if script=='simulate-pair.mjs' else script,*args,**kw)
server.main()`],
  } : {command:'/bin/sh',args:[launcher]};
  await client.connect(new StdioClientTransport({...transport,
    env:{PATH:process.env.PATH, LOW_POLY_PYTHON:process.env.LOW_POLY_PYTHON || 'python3',
      LOW_POLY_WORKSPACE_DIR:root, LOW_POLY_UPDATE_CHECK:'0'}}));
  t.after(() => client.close());
  const call = async (name,args) => {
    const r = await client.callTool({name,arguments:args});
    assert.ok(!r.isError, r.content[0]?.text);
    return r.structuredContent ?? JSON.parse(r.content[0].text);
  };
  return {call,client};
}

async function monitor(t,client) {
  const {contents} = await client.readResource({uri:'ui://low-poly-director/director.html'});
  const browser = await chromium.launch({executablePath:process.env.LOW_POLY_CHROMIUM_PATH,
    args:['--enable-unsafe-swiftshader']});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:430,height:900}});
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.exposeFunction('invoke', req => client.callTool(req));
  await page.setContent('<iframe style="border:0;width:410px;height:880px"></iframe>');
  await page.evaluate(html => {
    const frame = document.querySelector('iframe');
    window.onmessage = async ({data,source}) => {
      if (source !== frame.contentWindow || data.id == null) return;
      let result = {};
      if (data.method === 'ui/initialize') result = {protocolVersion:data.params.protocolVersion,
        hostInfo:{name:'test',version:'1'},hostCapabilities:{serverTools:{}},hostContext:{}};
      if (data.method === 'tools/call') result = await window.invoke(data.params);
      source.postMessage({jsonrpc:'2.0',id:data.id,result},'*');
    };
    frame.srcdoc = html;
  },contents[0].text);
  const f = page.frameLocator('iframe');
  return {f,errors,page};
}

test('served MCP panel publishes, previews, inserts and upgrades across scenes', async t => {
  const {call,client} = await connect(t);
  const create = (name,color) => call('create_low_poly_scene',{scene:{name,insertion_appearance:'color',
    cameras:[{id:'side',name:'Lateral',location:[4,0,2],target:[0,0,0]}],
    objects:[{id:'box',kind:'cube',color,location:[3,0,0]}]}});
  const a = await create('origem','#1111aa');
  const b = await create('destino','#ee6655');
  const {f,errors,page} = await monitor(t,client);
  const el = name => f.locator('#assets-'+name);
  const switchTo = async scene => {
    await f.locator('#scene-select').selectOption(scene.scene_id);
    await f.locator('#scene-label[title="'+scene.scene_id.split('-')[0]+'"]').waitFor();
    await el('open').click();
  };
  const publish = async version => {
    await el('name').fill('modelo');
    await el('publish').click();
    await el('status').getByText('v'+version+' disponível').waitFor();
    await el('detail').getByText('cube · v'+version).waitFor();
  };
  await f.locator('#timeline-open').click();
  await f.locator('#timeline-last').fill('5');
  await f.locator('#timeline-add').click();
  await f.locator('#timeline-status').filter({hasText:'5 quadros'}).waitFor();
  await f.locator('#timeline-first').fill('6');
  await f.locator('#timeline-last').fill('8');
  await f.locator('#timeline-add').click();
  await f.locator('#timeline-status').filter({hasText:'8 quadros'}).waitFor();
  const thumbs = f.locator('#timeline-strip button');
  await f.locator('#timeline-strip button:nth-child(2) canvas[width="480"]').waitFor();
  await f.locator('#timeline-play').click();
  await f.locator('#timeline-time').filter({hasText:'q8 / 8 · trecho 2'}).waitFor();
  await thumbs.first().click();
  await f.locator('#timeline-time').filter({hasText:'q1 / 8'}).waitFor();
  await thumbs.last().dragTo(thumbs.first());
  await f.locator('#timeline-list li').first().filter({hasText:'Origem q6'}).waitFor();
  await f.locator('#timeline-list li').last().getByText('Retirar').click();
  await f.locator('#timeline-status').filter({hasText:'3 quadros'}).waitFor();
  await f.getByLabel('Saída do trecho 1').fill('9');
  await f.locator('#timeline-list').getByText('Ajustar').click();
  await f.locator('#timeline-status').filter({hasText:'4 quadros'}).waitFor();
  await f.locator('#timeline-multi summary').click();
  await f.locator('#timeline-angles button').last().waitFor();
  // Trigger a live cut on the displayed frame, independent of the test host's speed.
  await f.locator('#timeline-time').evaluate(time => {
    const observer = new MutationObserver(() => {
      if (!time.textContent.startsWith('q3 / 4')) return;
      observer.disconnect();
      document.querySelector('#timeline-angles button:last-child').click();
    });
    observer.observe(time,{childList:true});
  });
  await f.locator('#timeline-play').click();
  await f.locator('#timeline-time').filter({hasText:'q4 / 4 · trecho 2'}).waitFor();
  const montage = await call('get_low_poly_timeline',{});
  assert.deepEqual(montage.clips.map(c=>[c.first,c.last,c.active_camera]),[[6,7,null],[8,9,'side']]);
  assert.ok(await f.locator('#timeline-dialog').evaluate(d=>d.scrollWidth<=d.clientWidth));
  await f.getByLabel('Transição do trecho 2').selectOption('white');
  await f.locator('#timeline-list li').last().getByText('Ajustar').click();
  await f.locator('#timeline-time').filter({hasText:'q2 / 3 · trecho 2'}).waitFor();
  assert.equal(await f.locator('#timeline-screen').evaluate(c=>c.getContext('2d').getImageData(0,0,1,1).data[0]),255);
  await f.getByLabel('Transição do trecho 2').selectOption('cut');
  await f.locator('#timeline-list li').last().getByText('Ajustar').click();
  await f.locator('#timeline-time').filter({hasText:'q3 / 4 · trecho 2'}).waitFor();
  await f.locator('#timeline-close').click();
  const output = await call('export_low_poly_timeline',{expected_version:montage.version+2});
  const pixels = execFileSync('ffmpeg',['-v','error','-i',output.file,'-vf','scale=160:90','-pix_fmt','gray','-f','rawvideo','-']);
  const size = 160*90;
  assert.equal(pixels.length,4*size);
  const delta = i => pixels.subarray(i*size,(i+1)*size).reduce((sum,v,j)=>sum+Math.abs(v-pixels[(i-1)*size+j]),0)/size;
  assert.ok(delta(2)>1 && delta(1)<0.5 && delta(3)<0.5, [1,2,3].map(delta).join(', '));
  assert.equal((await call('get_low_poly_timeline',{})).clips[0].first,6);
  await switchTo(a);
  await publish(1);
  assert.ok(await el('preview').evaluate(c => c.getContext('2d').getImageData(0,0,c.width,c.height).data.some(v=>v)));
  assert.ok(await el('dialog').evaluate(d=>d.scrollWidth<=d.clientWidth));
  await el('close').click();
  await switchTo(b);
  await publish(2);
  if (process.env.EXTREME_TEST_SCREENSHOT) await page.screenshot({path:process.env.EXTREME_TEST_SCREENSHOT});
  await el('version').selectOption('1');
  await el('id').fill('copia');
  await el('x').fill('-2');
  await el('insert').click();
  await el('dialog').waitFor({state:'hidden'});
  const read = scene => call('get_low_poly_director_state',{project:'default',scene_id:scene.scene_id});
  const saved = await read(b);
  assert.equal(saved.scene.objects[1].color,'#1111aa');
  await el('open').click();
  await el('update').click();
  await el('dialog').waitFor({state:'hidden'});
  const before = await read(b);
  const obj = before.scene.objects[1];
  assert.equal(obj.color,'#ee6655');
  assert.deepEqual(obj.location,[-2,0,0]);
  assert.equal((await read(a)).revision,a.revision);
  await f.locator('#continue-scene').click();
  await f.locator('#continue-title').fill('Continuação');
  await f.locator('#continue-frame').fill('12');
  await f.locator('#continue-mode').selectOption('motion');
  await f.locator('#continue-selection').selectOption('some');
  await f.locator('#continue-objects').selectOption('copia');
  await f.locator('#continue-submit').click();
  await f.locator('#scene-origin').filter({hasText:'q12'}).waitFor({timeout:15000}).catch(async () => {
    assert.fail(await f.locator('#scene-toolbar').innerText());
  });
  const next = await read({scene_id:await f.locator('#scene-select').inputValue()});
  assert.notEqual(next.scene_id,b.scene_id);
  assert.equal(next.scene.animation.frames,109);
  assert.deepEqual(next.scene.objects.map(item => item.id), ['copia']);
  assert.deepEqual(next.scene.objects[0].project_asset,obj.project_asset);
  const audit = await call('audit_low_poly_continuity',{scene_id:next.scene_id});
  assert.equal(audit.unchanged,true);
  assert.equal((await read(b)).revision,before.revision);
  await f.locator('#manage-scenes').click();
  const row = f.locator('.scene-catalog-item').filter({hasText:'Continuação'});
  await row.getByRole('button',{name:'Aprovar e proteger'}).click();
  await row.getByRole('button',{name:'Desproteger'}).waitFor();
  const edit = {scene_id:next.scene_id,base_revision:next.revision,changes:{sky_color:'#55aaee'}};
  const blocked = await client.callTool({name:'revise_low_poly_scene',arguments:edit});
  assert.equal(blocked.isError,true);
  await row.getByRole('button',{name:'Desproteger'}).click();
  await row.getByRole('button',{name:'Aprovar e proteger'}).waitFor();
  await call('revise_low_poly_scene',edit);
  assert.deepEqual(errors,[]);
});

for (const controlled of [false,true]) test(`flight-${controlled ? 2 : 1} continued in the monitor matches the uninterrupted MP4 across the cut`, async t => {
  const {call,client} = await connect(t);
  const create = frames => call('create_low_poly_scene',{scene:{
    name:'flight-'+frames,preset:'studio',width:320,height:180,insertion_appearance:'color',
    animation:{frames,fps:24},camera:{location:[0,-12,5],target:[0,0,5],lens:32},
    objects:[{id:'ball',kind:'sphere',color:'#ff4422',location:[-2,0,7]}],
    flight:controlled ? {model:'flight-2',object_id:'ball',velocity:[4,0,0],
      controls:[{at:0,throttle:.2},{at:1,bank:25,pitch:8,throttle:.8}]} : {object_id:'ball',velocity:[4,0,0],wind:[1,0],drag_per_meter:.02}
  }});
  const reference = await create(25);
  const origin = await create(13);
  const {f,errors} = await monitor(t,client);
  await f.locator('#flight-state').waitFor();
  await f.locator('#continue-scene').click();
  await f.locator('#continue-frame').fill('13');
  await f.locator('#continue-mode').selectOption('flight');
  await f.locator('#continue-selection').selectOption('empty');
  assert.ok(await f.locator('#continue-submit').isDisabled());
  await f.locator('#continue-selection').selectOption('all');
  await f.locator('#continue-submit').click();
  await f.locator('#scene-origin').filter({hasText:'q13'}).waitFor();
  const next = await call('get_low_poly_director_state',{scene_id:await f.locator('#scene-select').inputValue()});
  if (controlled) {
    assert.equal(next.scene.flight.resume.command_time,.5);
    assert.ok(next.scene.flight.resume.bank>10);
  } else assert.ok(next.scene.flight.velocity[2] < -4);
  await compareCut(call,reference,origin,next,1);
  assert.deepEqual(errors,[]);
});

async function compareCut(call,reference,origin,next,start) {
  const clip = ({scene_id,revision},first,last) => ({scene_id,revision,first,last});
  const render = async (clips,expected_version) => {
    const {version} = await call('save_low_poly_timeline',{clips,expected_version});
    const {file} = await call('export_low_poly_timeline',{expected_version:version});
    return execFileSync('ffmpeg',['-v','error','-i',file,'-pix_fmt','gray','-f','rawvideo','-'],{maxBuffer:2e6});
  };
  const base = await render([clip(reference,start,start+24)],0);
  const cut = await render([clip(origin,start,start+12),clip(next,2,13)],1);
  const size = 320*180;
  assert.equal(cut.length,25*size);
  assert.equal(base.length,cut.length);
  const diff = (i,j) => cut.subarray(i*size,(i+1)*size)
    .reduce((sum,v,k)=>sum+Math.abs(v-base[j*size+k]),0)/size;
  for (let i=0;i<25;i++) assert.ok(diff(i,i)<.1,'frame '+(i+1)+' delta '+diff(i,i));
  assert.ok(diff(13,12)>.1,'cut must show motion');
}

test('monitor resumes a pile-up and exports the next hit once in the MP4 and Clay guide', async t => {
  const {call,client} = await connect(t);
  const scene = JSON.parse(await readFile(new URL('../examples/fio-de-ariadne.json',import.meta.url)));
  Object.assign(scene,{width:320,height:180});
  scene.objects.push({...scene.objects[0],id:'verde',color:'#30aa50',location:[-22,0,0],
    keyframes:[{frame:97,location:[-2,0,0],rotation_z:0}]});
  const origin = await call('create_low_poly_scene',{scene});
  const {f,errors} = await monitor(t,client);
  await f.locator('#continue-scene').click();
  await f.locator('#continue-frame').fill('60');
  await f.locator('#continue-mode').selectOption('vehicles');
  await f.locator('#continue-selection').selectOption('empty');
  assert.ok(await f.locator('#continue-submit').isDisabled());
  await f.locator('#continue-selection').selectOption('all');
  await f.locator('#continue-submit').click();
  await f.locator('#scene-origin').filter({hasText:'q60'}).waitFor();
  const next = await call('get_low_poly_director_state',{scene_id:await f.locator('#scene-select').inputValue()});
  assert.ok(next.scene.vehicle_resume.azul.velocity[0]<0);
  assert.ok(next.scene.vehicle_resume.coral.velocity[0]>0);
  assert.ok(next.scene.objects.find(o=>o.id==='verde').keyframes.length);
  await compareCut(call,origin,origin,next,48);
  const pack=await call('export_low_poly_timeline_guides',{expected_version:2});
  const guide=JSON.parse(await readFile(join(pack.folder,'scene.json')));
  const hits=guide.events.filter(e=>e.action.includes('Match contact'));
  assert.equal(hits.length,1);
  assert.match(hits[0].action,/azul and verde/);
  assert.ok(Math.abs(hits[0].time-22/24)<.001);
  const raw=execFileSync('ffmpeg',['-v','error','-i',join(pack.folder,'scene.mp4'),'-pix_fmt','gray','-f','rawvideo','-'],{maxBuffer:2e6});
  assert.equal(raw.length,25*320*180);
  assert.deepEqual(errors,[]);
});

test('monitor shows load and foot recovery, then a motion cut keeps the gesture in MP4 and Clay', async t => {
  const {call,client} = await connect(t);
  const scene = await call('get_low_poly_example',{name:'apoio-articulado'});
  Object.assign(scene,{width:320,height:180});
  const origin = await call('create_low_poly_scene',{scene});
  const {f,errors} = await monitor(t,client);
  const badge = f.locator('#soft-contact-state');
  await badge.waitFor();
  for (const [frame,label] of [[49,/28.*N/],[73,/Passo de recuo/],[77,/Apoio recuperado/],[84,/Retorno do pé/]]) {
    await f.locator('#scrubber').evaluate((el,value)=>{
      el.value=String(value);
      el.dispatchEvent(new Event('input',{bubbles:true}));
    },frame);
    await badge.filter({hasText:label}).waitFor({timeout:5000});
  }
  await f.locator('#continue-scene').click();
  await f.locator('#continue-frame').fill('73');
  await f.locator('#continue-mode').selectOption('motion');
  await f.locator('#continue-submit').click();
  await f.locator('#scene-origin').filter({hasText:'q73'}).waitFor();
  const next = await call('get_low_poly_director_state',{scene_id:await f.locator('#scene-select').inputValue()});
  assert.equal(next.scene.soft_contact.captured_seconds[0],4.5);
  await compareCut(call,origin,origin,next,61);
  const pack = await call('export_low_poly_timeline_guides',{expected_version:2});
  const text = await readFile(join(pack.folder,'scene-motion.txt'),'utf8');
  assert.match(text,/right-foot recovery/);
  assert.deepEqual(errors,[]);
});

test('monitor follows a baked fall and reopens the cut',async t=>{
  const {call,client}=await connect(t);
  const scene=await call('get_low_poly_example',{name:'tropeco'});
  const src=await call('create_low_poly_scene',{scene});
  const {f,errors}=await monitor(t,client);
  const badge=f.locator('#soft-contact-state');
  await badge.filter({hasText:'Marcha dirigida'}).waitFor();
  await f.locator('#scrubber').evaluate(el=>{
    el.value='23';
    el.dispatchEvent(new Event('input',{bubbles:true}));
  });
  await badge.filter({hasText:'Queda articulada'}).waitFor();
  const res=await call('continue_low_poly_scene',{scene_id:src.scene_id,base_revision:src.revision,frame:23,mode:'motion'});
  assert.notEqual(res.scene_id,src.scene_id);
  const audit=await call('check_low_poly_contacts',{scene_id:res.scene_id,revision:res.revision,clearance:0});
  assert.ok(audit.ok,JSON.stringify(audit.summary));
  assert.ok(audit.floor_contact.supported_frames>0);
  assert.deepEqual(errors,[]);
});

for (const name of ['apoio-em-dupla','apoio-multiplo'])
test('shared interaction stays synchronized in the monitor, MP4 cut and Clay guide ' + name, async t => {
  const {call,client} = await connect(t);
  const scene = await call('get_low_poly_example',{name});
  Object.assign(scene,{width:320,height:180});
  const origin = await call('create_low_poly_scene',{scene});
  const {f,errors,page} = await monitor(t,client);
  const badge = f.locator('#soft-contact-state');
  await badge.filter({hasText:'Apoio / Apoio'}).waitFor();
  await f.locator('#scrubber').evaluate(el=>{
    el.value='22';
    el.dispatchEvent(new Event('input',{bubbles:true}));
  });
  assert.match(await badge.getAttribute('title'), /body-kun.*body-chan/);
  assert.ok(await badge.evaluate(el=>document.documentElement.scrollWidth<=innerWidth));
  if (scene.body_interaction.multicontact) {
    const toggle=f.locator('#contact-toggle');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-pressed'),'true');
    await f.locator('#contact-markers span').first().waitFor({timeout:5000});
    assert.ok(await badge.evaluate(el=>document.documentElement.scrollWidth<=innerWidth));
  }
  if (process.env.PAIR_SCREENSHOT) {
    await badge.scrollIntoViewIfNeeded();
    await page.screenshot({path:process.env.PAIR_SCREENSHOT});
  }
  await f.locator('#continue-scene').click();
  await f.locator('#continue-frame').fill('22');
  await f.locator('#continue-mode').selectOption('motion');
  await f.locator('#continue-selection').selectOption('all');
  await f.locator('#continue-submit').click();
  await f.locator('#scene-origin').filter({hasText:'q22'}).waitFor();
  const next = await call('get_low_poly_director_state',{scene_id:await f.locator('#scene-select').inputValue()});
  const pair = next.scene.body_interaction;
  assert.deepEqual(Object.keys(pair.track.tracks).sort(),[...pair.actors].sort());
  assert.equal(pair.captured_seconds[0],21/16);
  const audit = await call('check_low_poly_contacts',{scene_id:next.scene_id,revision:next.revision,clearance:0});
  assert.equal(audit.body_interaction.samples,44);
  if (scene.body_interaction.multicontact) {
    assert.ok(audit.body_interaction.multicontact.max_active > 0);
    assert.equal(audit.body_interaction.multicontact.friction_errors,0);
  }
  await compareCut(call,origin,origin,next,10);
  const pack = await call('export_low_poly_timeline_guides',{expected_version:2});
  const guide = await readFile(join(pack.folder,'scene-motion.txt'),'utf8');
  assert.match(guide,/Preserve both actors/);
  if (scene.body_interaction.multicontact) assert.match(guide,/simultaneous contact patches/);
  assert.ok(audit.ok, JSON.stringify(audit.summary));
  assert.deepEqual(errors,[]);
});

for (const control of ['dynamic','hybrid']) test(`locomotion in MCP monitor, replayed cut, MP4 and Clay (${control})`, async t => {
  const {call,client} = await connect(t);
  const scene = await call('get_low_poly_example',{name:'marcha-dinamica'});
  Object.assign(scene,{width:320,height:180});
  if(control==='hybrid')Object.assign(scene.body_interaction.locomotion,{
    control,trip:{actor:'ator',foot:'R',at:1.35,duration:.18,force:400}
  });
  const origin = await call('create_low_poly_scene',{scene});
  const {f,errors,page} = await monitor(t,client);
  await f.locator('#scene-label[title="marcha-dinamica"]').waitFor();
  const badge = f.locator('#soft-contact-state');
  await f.locator('#scrubber').evaluate(el=>{
    el.value='22';
    el.dispatchEvent(new Event('input',{bubbles:true}));
  });
  await badge.waitFor();
  assert.ok((await badge.innerText()).trim());
  if(control==='hybrid'){
    assert.match(await badge.innerText(),/Guiada/);
    for(const [frame,phase] of [[23,/Física/],[22,/Guiada/]]){
      await f.locator('#scrubber').evaluate((el,n)=>{
        el.value=String(n);
        el.dispatchEvent(new Event('input',{bubbles:true}));
      },frame);
      await badge.filter({hasText:phase}).waitFor({timeout:5000});
    }
  }
  if(process.env.LOCOMOTION_SCREENSHOT) {
    await badge.scrollIntoViewIfNeeded();
    await page.screenshot({path:process.env.LOCOMOTION_SCREENSHOT});
  }
  await f.locator('#continue-scene').click();
  await f.locator('#continue-frame').fill('22');
  await f.locator('#continue-mode').selectOption('motion');
  await f.locator('#continue-selection').selectOption('all');
  await f.locator('#continue-submit').click();
  await f.locator('#scene-origin').filter({hasText:'q22'}).waitFor();
  const next = await call('get_low_poly_director_state',{scene_id:await f.locator('#scene-select').inputValue()});
  assert.equal(next.scene.body_interaction.track.schema,2);
  assert.equal(next.scene.body_interaction.captured_seconds[0],21/16);
  const audit = await call('check_low_poly_contacts',{scene_id:next.scene_id,revision:next.revision,clearance:0});
  assert.equal(audit.body_interaction.samples,44);
  assert.equal(audit.body_interaction.phases.length,1);
  await compareCut(call,origin,origin,next,10);
  const pack = await call('export_low_poly_timeline_guides',{expected_version:2});
  assert.match(await readFile(join(pack.folder,'scene-motion.txt'),'utf8'), /Match gait/);
  assert.deepEqual(errors,[]);
});

for(const [model,foot] of [['male','L'],['female','R']])
test(`staged kneel in MCP monitor and MP4 (${model})`, {skip:!process.env.STAGED_REVIEW}, async t=>{
  const {copyFile,writeFile,mkdir}=await import('node:fs/promises');
  const dir=join(process.env.STAGED_REVIEW,model);
  await mkdir(dir,{recursive:true});
  const {call,client}=await connect(t,true);
  const scene=await call('get_low_poly_example',{name:'ajoelhar-levantar'});
  Object.assign(scene,{width:640,height:360,animation:{frames:192,fps:16}});
  const motion=scene.body_interaction.locomotion;
  scene.objects[0].actor.model=model;
  motion.kneel.foot=foot;
  motion.control='hybrid';
  motion.rise.at=4.6;
  const {scene_id,revision}=await call('create_low_poly_scene',{scene});
  const state=await call('get_low_poly_director_state',{scene_id});
  const track=state.scene.body_interaction.track;
  await writeFile(join(dir,'events.json'),JSON.stringify(track.events,null,2));
  assert.ok(track.events.some(e=>e.kind==='rise_complete'));
  const {f,errors}=await monitor(t,client);
  await f.locator('#scene-label[title="ajoelhar-levantar"]').waitFor();
  const canvas=f.locator('#stage > canvas:not(#path-canvas)');
  const frames=[17,40,65,80,100,120,145,190];
  for(const frame of [...frames,65]){
    await f.locator('#scrubber').evaluate((el,n)=>{
      el.value=String(n);
      el.dispatchEvent(new Event('input',{bubbles:true}));
    },frame);
    await canvas.screenshot({path:join(dir,'monitor-'+frame+'.png')});
  }
  assert.deepEqual(errors,[]);
  const {version}=await call('save_low_poly_timeline',{clips:[{scene_id,revision,first:1,last:192}],expected_version:0});
  const {file}=await call('export_low_poly_timeline',{expected_version:version});
  await copyFile(file,join(dir,'subida.mp4'));
  const probe=JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams','v:0','-show_streams','-of','json',file]));
  assert.equal(Number(probe.streams[0].nb_frames),192);
  assert.equal(probe.streams[0].r_frame_rate,'16/1');
  // Compare orange silhouettes, excluding the grey set and monitor guides.
  const size=320*180*3;
  const raw=path=>execFileSync('ffmpeg',['-v','error','-i',path,'-vf','scale=320:180',
    '-pix_fmt','rgb24','-f','rawvideo','-'],{maxBuffer:size*193});
  const movie=raw(file);
  assert.equal(movie.length,size*192);
  const overlap={};
  for(const frame of frames){
    const monitor=raw(join(dir,'monitor-'+frame+'.png'));
    let intersection=0,union=0;
    for(let i=0;i<size;i+=3){
      const k=i+size*(frame-1);
      const a=monitor[i]-monitor[i+2]>58, b=movie[k]-movie[k+2]>58;
      if(a||b)union++;
      if(a&&b)intersection++;
    }
    overlap[frame]=intersection/union;
    assert.ok(overlap[frame]>.88,'silhouette mismatch at frame '+frame+': '+overlap[frame]);
  }
  await writeFile(join(dir,'overlap.json'),JSON.stringify(overlap,null,2));
});

for (const [example, asset] of [['manequim-pro','mannequin'], ['manequim-feminino','female']])
test('served MCP panel loads the UAL mannequin and clips for ' + example, async t => {
  const {call,client} = await connect(t);
  const scene = JSON.parse(await readFile(new URL('../examples/' + example + '.json', import.meta.url), 'utf8'));
  if (asset === 'mannequin') delete scene.objects[0].actor.model;
  await call('create_low_poly_scene', {scene});
  const requested = [];
  const {f,errors} = await monitor(t, {
    readResource: request => client.readResource(request),
    callTool(request) {
      if (request.name === 'get_low_poly_universal_asset') requested.push(request.arguments.name);
      return client.callTool(request);
    },
  });
  await f.locator('#scene-label[title="' + example + '"]').waitFor({timeout:15000});
  await f.locator('#scrubber').evaluate(el=>{
    el.value='7';
    el.dispatchEvent(new Event('input',{bubbles:true}));
  });
  assert.deepEqual(requested.sort(), [asset,'motions']);
  assert.deepEqual(errors, []);
});
