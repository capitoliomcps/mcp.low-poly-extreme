import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { chromium } from 'playwright';

test('served MCP panel publishes, previews, inserts and upgrades across scenes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extreme-assets-'));
  t.after(() => rm(root, { recursive:true, force:true }));
  const client = new Client({name:'test', version:'1'});
  const launcher = fileURLToPath(new URL('../scripts/run-local.sh', import.meta.url));
  await client.connect(new StdioClientTransport({command:'/bin/sh',args:[launcher],
    env:{PATH:process.env.PATH, LOW_POLY_PYTHON:process.env.LOW_POLY_PYTHON || 'python3',
      LOW_POLY_WORKSPACE_DIR:root, LOW_POLY_UPDATE_CHECK:'0'}}));
  t.after(() => client.close());
  const call = async (name,args) => {
    const r = await client.callTool({name,arguments:args});
    assert.ok(!r.isError, r.content[0]?.text);
    return r.structuredContent ?? JSON.parse(r.content[0].text);
  };
  const create = (name,color) => call('create_low_poly_scene',{scene:{name,insertion_appearance:'color',
    objects:[{id:'box',kind:'cube',color,location:[3,0,0]}]}});
  const a = await create('origem','#1111aa');
  const b = await create('destino','#ee6655');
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
