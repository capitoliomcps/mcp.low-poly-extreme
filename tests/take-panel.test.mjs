// Real MCP server, offline MCP App and public controls. The host can omit
// the temporary job tools from a connection without changing the active shot.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { chromium } from 'playwright';

const hash = x => createHash('sha256').update(x).digest('hex');
for (const scenario of ['rehearsal','timeline','preferred']) test('temporary take • Q95 • '+scenario, async t => {
  const dir = await mkdtemp(join(tmpdir(),'take-panel-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const project = 'default', scene_id = 'plataforma-yes', revision = '0123456789ab';
  const source = process.env.TAKE_INPUTS ? join(process.env.TAKE_INPUTS,'yes.json') : 'tests/fixtures/platform-yes.json';
  const saved = join(dir,project,scene_id,'revisions',revision);
  await mkdir(saved,{recursive:true});
  const doc = JSON.parse(await readFile(source));
  if (!process.env.TAKE_INPUTS) Object.assign(doc,JSON.parse(await readFile('tests/fixtures/platform-cameras.json')));
  if (scenario === 'preferred') {
    for (const rule of doc.direction.coverage) if (rule.event === 'resposta') rule.visibility = 'preferred';
  }
  await writeFile(join(saved,'scene.json'),JSON.stringify(doc));
  await writeFile(join(dir,project,'.timeline.json'),JSON.stringify({version:7,
    clips:[{scene_id,revision,first:1,last:240,camera_id:'escuta'}]}));
  await writeFile(join(saved,'revision.json'),JSON.stringify({project,scene_id,revision,name:scene_id,
    created_at:'2026-12-18',fps:24,frames:240,width:960,height:540}));
  await writeFile(join(dir,'host.html'),'<iframe width="1220" height="850"></iframe>');
  const client = new Client({name:'take-panel',version:'1'});
  const env = {PATH:process.env.PATH,LOW_POLY_UPDATE_CHECK:'0',LOW_POLY_WORKSPACE_DIR:dir,
    LOW_POLY_PROJECT_ROOTS:'[]',LOW_POLY_COMPACT_HISTORY:'0'};
  await client.connect(new StdioClientTransport({command:'python3',args:['server.py'],env}));
  t.after(() => client.close());
  const browser = await chromium.launch({executablePath:[process.env.LOW_POLY_CHROMIUM_PATH,
    chromium.executablePath(),'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/chromium']
    .find(p=>p && existsSync(p)),
    args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  t.after(() => browser.close());
  const page = await browser.newPage({offline:true});
  const calls=[], errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  let reduced = false, substitute;
  await page.exposeFunction('invoke', async req => {
    calls.push(req.name);
    if (reduced && req.name==='get_low_poly_capabilities')
      return {structuredContent:{cinema:{panel:false}}};
    const answer = await client.callTool(req);
    if (substitute && req.arguments.artifact_id) answer.content.find(b => b.type === 'image').data = substitute;
    return answer;
  });
  const html = (await client.readResource({uri:'ui://low-poly-director/director.html'})).contents[0].text;
  const call = async (name,args) => {
    const answer = await client.callTool({name,arguments:args});
    assert.ok(!answer.isError,answer.isError && answer.content[0].text);
    return answer;
  };
  const result = await call('open_low_poly_director',{project,scene_id});
  await page.goto(pathToFileURL(join(dir,'host.html')).href);
  await page.evaluate(({html,result}) => {
    const iframe = document.querySelector('iframe');
    window.onmessage = async ({data,source}) => {
      if (source!==iframe.contentWindow) return;
      if (data.method==='ui/notifications/initialized')
        source.postMessage({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:result},'*');
      if (data.id==null) return;
      let answer = {};
      if (data.method==='ui/initialize') answer={protocolVersion:data.params.protocolVersion,
        hostInfo:{name:'local',version:'1'},hostCapabilities:{serverTools:{}},hostContext:{}};
      if (data.method==='tools/call') answer=await window.invoke(data.params);
      source.postMessage({jsonrpc:'2.0',id:data.id,result:answer},'*');
    };
    iframe.srcdoc=html;
  },{html,result});
  const frame=page.frames()[1];
  await frame.waitForFunction(()=>document.querySelector('canvas[aria-label^="Cena 3D "]'));
  const monitor=async()=>frame.evaluate(()=>{
    const canvas=document.querySelector('canvas[aria-label^="Cena 3D "]');
    return {scene:canvas.ariaLabel,revision:document.querySelector('#revision').title,
      frame:document.querySelector('#frame-value').value,png:canvas.toDataURL()};
  });
  await frame.locator('#scrubber').evaluate(el=>{el.value=95;el.dispatchEvent(new Event('input',{bubbles:true}));});
  const before=await monitor();
  assert.equal(before.revision,revision);
  assert.equal(parseInt(before.frame),95);
  const data={project,basis:{kind:'new',scene:{name:'outro',objects:[{kind:'cube',id:'cubo'}]}},
    record:{request:'Luz',brief:{action:'plan'}},operations:[{type:'light',preset:'overcast'}],preserve:[]};
  const plan=(await call('plan_low_poly_take',data)).structuredContent;
  const target=scenario==='timeline' ? {kind:'timeline',version:7} : {kind:'revision',scene_id,revision};
  const started=(scenario==='rehearsal' ? await call('rehearse_low_poly_take',{...data,plan_hash:plan.plan_hash}) :
    await call('check_low_poly_take',{project,target,events:['resposta'],intervals:[{first:98,last:98}]})).structuredContent;
  assert.ok(started.job_id);
  await frame.locator('#take-preview summary').click();
  const open=async()=>{
    await frame.locator('#take-job').fill(started.job_id);
    await frame.locator('#take-open').click();
  };
  await open();
  await frame.waitForFunction(()=>document.querySelector('#take-image').naturalWidth>0);
  const image=await frame.locator('#take-image').getAttribute('src');
  const final=(await call('get_low_poly_take_job',{project,job_id:started.job_id})).structuredContent;
  const digest=hash(Buffer.from(image.split(',')[1],'base64'));
  const selected = await frame.locator('#take-frames').inputValue();
  const picture = final.result.captures.find(c=>c.artifact_id===selected);
  assert.equal(digest,picture.sha256);
  const label = await frame.locator('#take-status').textContent();
  const option = await frame.locator('#take-frames option:checked').textContent();
  if (scenario==='preferred') {
    assert.match(label,/Preferencial .*não bloqueia.*declarada falhou/);
    assert.doesNotMatch(label,/Obrigatória .*falhou/);
    assert.match(option,/preferencial falhou/);
  }
  if (scenario==='timeline') {
    assert.equal(picture.camera,'camera:escuta');
    assert.match(label,/exibida passou.*declarada falhou/);
    assert.match(option,/saída Q98.*trecho 1.*exibida.*origem Q98/);
    const other=final.result.captures.find(c=>c.camera==='camera');
    const otherImage=await call('get_low_poly_take_job',{project,job_id:started.job_id,artifact_id:other.artifact_id});
    substitute=otherImage.content.find(b=>b.type==='image').data;
    assert.notEqual(hash(Buffer.from(substitute,'base64')),digest);
    await open();
    await frame.waitForFunction(()=>document.querySelector('#take-status').textContent.includes('indisponível'));
    assert.ok(await frame.locator('#take-image').isHidden());
    assert.equal(await frame.locator('#take-image').getAttribute('src'),null);
    substitute=null;
  }
  t.diagnostic(JSON.stringify({scenario,label,option}));
  assert.deepEqual(await monitor(),before);
  const hits=calls.filter(c=>c==='get_low_poly_take_job').length;
  reduced=true;
  await open();
  await frame.waitForFunction(()=>document.querySelector('#take-status').textContent.includes('indisponível'));
  assert.ok(await frame.locator('#take-image').isHidden());
  assert.equal(calls.filter(c=>c==='get_low_poly_take_job').length,hits);
  assert.deepEqual(await monitor(),before);
  assert.deepEqual(errors,[]);
  t.diagnostic(JSON.stringify({scene:before.scene,revision,frame:before.frame,before:hash(before.png),
    after:hash((await monitor()).png),capture:digest,app:hash(html),hits,errors}));
});
