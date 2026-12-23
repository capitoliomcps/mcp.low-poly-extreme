import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Vector3 } from 'three';
import { chromium } from 'playwright';
import { createRig, FRAMES, FPS } from '../web/cinema-rig.js';

test('mesmo trajeto, foco independente e quadro integral em 32 mm nos dois modos',()=>{
  const rig=createRig();
  for (let i=0;i<FRAMES;i++) {
    const t=i/FPS;
    const a=rig.pose(t,{hybrid:false});
    const location=rig.car.position.clone();
    assert.equal(rig.body.rotation.x,0);
    const b=rig.pose(t);
    assert.deepEqual(a.eye,b.eye);
    assert.deepEqual(a.target,b.target);
    assert.ok(location.equals(rig.car.position));
    assert.ok(b.focus>0 && b.focus<rig.camera.far);
    for (const hybrid of [true,false]) {
      rig.pose(t,{hybrid});
      for(const x of [-2.13,2.13]) for(const y of [0,1.5]) for(const z of [-1,1]) {
        const point=new Vector3(x,y,z).applyMatrix4(rig.car.matrixWorld).project(rig.camera);
        assert.ok(Math.max(...point.toArray().map(Math.abs))<1,'enquadramento Q'+(i+1));
      }
    }
  }
  const early=rig.pose(.22,{lead:.15}),late=rig.pose(.22,{lead:-.2});
  assert.deepEqual(early.target,late.target);
  assert.ok(early.focus-late.focus>1);
  assert.throws(()=>rig.pose(.7,{rate:1.5}),/aderência/);
});

test('contraprova na roda desenhada, carroceria inclinada sem elevar o pneu',()=>{
  const rig=createRig(), h=1e-5;
  for(const hybrid of [false,true]) {
    const at=t=>{
      rig.pose(t,{hybrid});
      return rig.car.userData.axles.map(({group})=>group.getWorldPosition(new Vector3()));
    };
    const prev=at(1-h), next=at(1+h);
    const {yaw}=rig.pose(1,{hybrid});
    const lateral=new Vector3(Math.sin(yaw),0,Math.cos(yaw));
    const slip=Math.abs(next[0].sub(prev[0]).dot(lateral)/(2*h));
    assert.ok(Math.abs(slip-(hybrid ? 0 : 1.064))<1e-6);
    assert.ok(prev.every(p=>Math.abs(p.y-rig.geometry.wheelRadius)<1e-10));
    assert.equal(rig.body.rotation.x!==0,hybrid);
  }
});

test('bancada WebGL local compara A/B, amostra o obturador e bloqueia a curva impossível', async t=>{
  const html=execFileSync(process.execPath,[fileURLToPath(new URL('../scripts/build-cinema-lab.mjs',import.meta.url))],
    {encoding:'utf8',maxBuffer:4*1024*1024});
  let browser;
  for (const executablePath of [process.env.LOW_POLY_CHROMIUM_PATH,undefined,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/chromium']) {
    try {
      browser=await chromium.launch({executablePath,args:['--enable-unsafe-swiftshader']});
      break;
    } catch { /* try next */ }
  }
  if(!browser) return t.skip('Chrome indisponível');
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844}});
  const errors=[], requests=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>requests.push(r.url()));
  page.setDefaultTimeout(8000);
  await page.setContent(html);
  const el=id=>page.locator('#cinema-'+id);
  const image=()=>el('screen').evaluate(c=>c.toDataURL());
  assert.equal(await el('error').textContent(),'');
  assert.ok(await el('dialog').evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  assert.match(await el('samples').innerText(),/8 subquadros/);
  const first=await image();
  await el('a').click();
  assert.match(await el('data').innerText(),/Esterço 0°/);
  assert.ok(first!==await image());
  await el('b').click();
  assert.ok(first===await image());
  await el('angle').selectOption('0');
  assert.ok(first!==await image());
  assert.match(await el('samples').innerText(),/1 amostra/);
  await el('rate').selectOption('1.5');
  assert.match(await el('error').innerText(),/aderência/);
  assert.ok(await el('screen').isHidden());
  await el('rate').selectOption('1');
  assert.ok(await el('screen').isVisible());
  await el('play').click();
  await page.waitForFunction(()=>document.querySelector('#cinema-frame').value==='48');
  await el('close').click();
  await el('dialog').waitFor({state:'detached'});
  assert.deepEqual(errors,[]);
  assert.deepEqual(requests,[]);
});
