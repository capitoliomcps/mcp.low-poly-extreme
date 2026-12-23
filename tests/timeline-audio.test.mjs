// Real stdio MCP + timeline dialog + Chromium Web Audio. Capture PCM after
// scheduling, before the device, with an AudioWorklet on the destination bus.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {cp,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {chromium} from 'playwright';

import {sampleAt} from '../web/timeline-audio.js';

const evidence=process.env.AUDIO_EVIDENCE;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const record=async (name,value)=>{
  if (evidence) await writeFile(join(evidence,name),Buffer.isBuffer(value) ? value : JSON.stringify(value,null,2));
};

function wav(pcm) {
  const header=Buffer.alloc(44);
  header.write('RIFF'); header.writeUInt32LE(pcm.length+36,4); header.write('WAVEfmt ',8);
  header.writeUInt32LE(16,16); header.writeUInt16LE(1,20); header.writeUInt16LE(2,22);
  header.writeUInt32LE(48000,24); header.writeUInt32LE(192000,28);
  header.writeUInt16LE(4,32); header.writeUInt16LE(16,34);
  header.write('data',36); header.writeUInt32LE(pcm.length,40);
  return Buffer.concat([header,pcm]);
}

function fixture() {
  const pcm=Buffer.alloc(672000*4);
  for(let i=0;i<pcm.length;i+=2) pcm.writeInt16LE(((i*3571)%4093)-2046,i);
  return wav(pcm);
}

// Leave the destination graph and sample clock real. Never use a decoded
// AudioBuffer or the input WAV as a stand-in for the monitor output.
function instrument() {
  window.events=[]; window.blocks=[]; window.draws=[];
  const Base=window.AudioContext;
  window.AudioContext=class extends Base {
    async resume() {
      await super.resume();
      if (this.tap) return;
      const url='data:text/javascript;base64,'+btoa(`
        class Tap extends AudioWorkletProcessor {
          process(inputs,outputs) {
            const [l,r]=inputs[0];
            if(l && r) {
              outputs[0][0].set(l); outputs[0][1].set(r);
            }
            this.port.postMessage([currentFrame,outputs[0][0],outputs[0][1],inputs[0].length]);
            return true;
          }
        }
        registerProcessor('tap',Tap);`);
      await this.audioWorklet.addModule(url);
      this.tap=new AudioWorkletNode(this,'tap',{outputChannelCount:[2]});
      this.tap.port.onmessage=({data})=>blocks.push(data);
      this.tap.connect(this.destination);
      window.clock=this;
    }
    createBufferSource() {
      const src=super.createBufferSource(), start=src.start.bind(src), stop=src.stop.bind(src);
      const connect=src.connect.bind(src);
      src.connect=destination=>{
        if (destination!==this.destination) throw Error('Unexpected destination');
        return connect(this.tap);
      };
      src.start=(when,offset,duration)=>{
        events.push({action:'start',issued:Math.round(this.currentTime*48000),
          at:Math.round(when*48000),offset:Math.round(offset*48000),
          duration:Math.round(duration*48000)});
        start(when,offset,duration);
        if (window.cancelScheduled) {
          window.cancelScheduled=false;
          queueMicrotask(()=>el('play').click());
        }
      };
      src.stop=(when=this.currentTime)=>{
        events.push({action:'stop',issued:Math.round(this.currentTime*48000),at:Math.round(when*48000)});
        stop(when);
      };
      return src;
    }
  };
  window.capture=(index)=>{
    const e=events[index], end=Math.min(events[index+1].at,e.at+e.duration);
    const pcm=new Int16Array((end-e.at)*2);
    let next=e.at;
    for (const [at,l,r,channels] of blocks) {
      if (at>=end || at+l.length<=e.at) continue;
      if (at!==next || channels!==2) throw Error('Missing or disconnected audio block at '+next);
      next+=l.length;
      for(let i=0;i<l.length;i++) {
        const n=at+i-e.at;
        if(n>=0 && n<end-e.at) {
          pcm[n*2]=Math.round(l[i]*32768);
          pcm[n*2+1]=Math.round(r[i]*32768);
        }
      }
    }
    if (next<end) throw Error('Incomplete audio capture at '+next);
    let output='';
    const bytes=new Uint8Array(pcm.buffer);
    for(let i=0;i<bytes.length;i+=16384) output+=String.fromCharCode(...bytes.subarray(i,i+16384));
    return btoa(output);
  };
}

test('audio • global transport, pauses, cuts, retry, direct seeks and partial client', {timeout:240000}, async t=>{
  const root=await mkdtemp(join(tmpdir(),'audio-test-'));
  let browser;
  const env={PATH:process.env.PATH,PYTHONDONTWRITEBYTECODE:'1',LOW_POLY_WORKSPACE_DIR:root,
    LOW_POLY_PROJECT_ROOTS:'[]',LOW_POLY_UPDATE_CHECK:'0',LOW_POLY_COMPACT_HISTORY:'0'};
  if (process.env.LOW_POLY_CHROMIUM_PATH) env.LOW_POLY_CHROMIUM_PATH=process.env.LOW_POLY_CHROMIUM_PATH;
  const client=new Client({name:'audio-test',version:'1'});
  // A poll may still be reading the revision when the last dialog closes.
  // Stop the browser and the stdio server before removing their workspace.
  t.after(async ()=>{
    try { await browser?.close(); }
    finally {
      try { await client.close(); }
      finally { await rm(root,{recursive:true,force:true}); }
    }
  });
  await client.connect(new StdioClientTransport({command:process.env.LOW_POLY_PYTHON||'python3',args:['server.py'],env}));
  const calls=[];
  const call=async(name,args={})=>{
    calls.push(name);
    const result=await client.callTool({name,arguments:args},{timeout:120000});
    if (result.isError) throw Error(result.content[0].text.slice(0,200));
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  const source=await call('create_low_poly_scene',{scene:{name:'meter',width:320,height:180,
    insertion_appearance:'color',appearance:'color',animation:{frames:336,fps:24},
    camera:{location:[0,-4,2],target:[0,0,0]},cameras:[{id:'side',name:'Side',location:[4,0,2],target:[0,0,0]}],
    objects:[{id:'box',kind:'cube',location:[1,0,0],color:'#aa3311'}]}});
  const {scene_id,revision}=source;
  const starts=[1,37,73,121,198,229,265];
  const clips=starts.map((first,i)=>({first,last:(starts[i+1]||337)-1,scene_id,revision,camera_id:i%2?'side':null}));
  const original=process.env.REF ? await readFile(join(process.env.REF,'sala-C.wav')) : fixture();
  const upload={sha256:sha(original),data_base64:original.toString('base64')};
  const audio=await call('import_low_poly_timeline_audio',upload);
  assert.deepEqual(await call('import_low_poly_timeline_audio',upload),audio);
  assert.equal(audio.samples,672000);
  const state=await call('save_low_poly_timeline',{clips,audio_id:audio.id,expected_version:0});
  assert.equal(state.audio.sha256,sha(original));
  await record('input.json',{wav:original.length,base64:upload.data_base64.length,state});
  const html=(await client.readResource({uri:'ui://low-poly-director/director.html'})).contents[0].text;
  await writeFile(join(root,'host.html'),'<iframe width="1220" height="850"></iframe>');
  browser=await chromium.launch({executablePath:[process.env.LOW_POLY_CHROMIUM_PATH,chromium.executablePath(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/chromium'].find(p=>p && existsSync(p)),
    args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  const host=await browser.newPage({offline:true,viewport:{width:1280,height:900}});
  const errors=[];
  host.on('pageerror',e=>errors.push(e.message));
  let filtered=true, delayedScene, pendingImage;

  await host.exposeFunction('invoke',async (req,id)=>{
    calls.push(req.name);
    const result=await client.callTool(req);
    if (req.name==='get_low_poly_timeline_source' && req.arguments.scene_id===delayedScene) {
      pendingImage.id=id;
      await Promise.all([pendingImage.promise,new Promise(resolve=>setTimeout(resolve,1300))]);
    }
    if (filtered && req.name==='get_low_poly_capabilities') {
      const caps=result.structuredContent ?? JSON.parse(result.content[0].text);
      delete caps.cinema.timeline_audio;
      return {content:[{type:'text',text:JSON.stringify(caps)}]};
    }
    return result;
  });
  await host.goto(pathToFileURL(join(root,'host.html')).href);
  const result=await client.callTool({name:'open_low_poly_director',arguments:{project:'default',scene_id}});
  await host.evaluate(({html,result})=>{
    const iframe=document.querySelector('iframe');
    window.onmessage=async ({data,source})=>{
      if(source!==iframe.contentWindow) return;
      if(data.method==='ui/notifications/initialized')
        source.postMessage({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:result},'*');
      if(data.id==null) return;
      let answer={};
      if(data.method==='ui/initialize') answer={protocolVersion:data.params.protocolVersion,
        hostInfo:{name:'local',version:'1'},hostCapabilities:{serverTools:{}},hostContext:{}};
      if(data.method==='tools/call') answer=await invoke(data.params,data.id);
      source.postMessage({jsonrpc:'2.0',id:data.id,result:answer},'*');
    };
    iframe.srcdoc=html;
  },{html,result});
  const page=host.frames()[1];
  await page.waitForFunction(()=>document.querySelector('canvas[aria-label^="Cena 3D "]'));
  await page.evaluate(instrument);
  await page.evaluate(()=>{
    window.el=k=>document.getElementById('timeline-'+k);
    new MutationObserver(()=>{
      if(window.clock) draws.push({at:Math.round(clock.currentTime*48000),frame:+el('seek').value});
    }).observe(el('time'),{childList:true});
  });
  const wait=async predicate=>{
    try { await page.waitForFunction(predicate,null,{timeout:22000}); }
    catch(e) { throw Error(JSON.stringify({errors,...await page.evaluate(()=>({time:el('time').textContent,
      status:el('status').textContent,events,firstDraws:draws.slice(0,16)}))}),{cause:e}); }
  };
  const play=()=>page.click('#timeline-play');
  await t.test('anotar durante a carga retoma as miniaturas sem reproduzir o áudio', async () => {
    await page.evaluate(()=>{
      const observer = new MutationObserver(()=>{
        const strip = el('strip');
        if (!strip.querySelector('canvas[data-ready]')) return;
        observer.disconnect();
        window.readyAtReview = strip.querySelectorAll('canvas[data-ready]').length;
        el('review').click();
      });
      observer.observe(el('strip'), {subtree:true,attributes:true,attributeFilter:['data-ready']});
    });
    await page.click('#timeline-open');
    await wait(()=>document.getElementById('review-dialog').open);
    assert.equal(await page.evaluate(()=>readyAtReview),1);
    await wait(()=>[...el('strip').children].every(c=>c.firstChild.dataset.ready));
    assert.equal(await page.evaluate(()=>el('strip').childElementCount),clips.length);
    await page.click('#review-close');
    await wait(()=>el('time').textContent.startsWith('q1 /'));
  });
  assert.ok(await page.isDisabled('#timeline-play'));
  assert.equal(calls.filter(n=>n==='get_low_poly_timeline_audio').length,0);
  assert.deepEqual(await call('get_low_poly_timeline'),state);
  filtered=false;
  await page.click('#timeline-refresh');
  await wait(()=>!el('play').disabled && el('time').textContent.startsWith('q1 /') &&
    [...el('strip').children].every(c=>c.firstChild.dataset.ready));
  await play();
  await wait(()=>events.length===2 && el('time').textContent.startsWith('q336 /'));
  await host.screenshot({path:join(evidence||root,'monitor.png')});
  for(const [q,n] of [[121,2],[229,6]]) {
    await page.evaluate(q=>{el('seek').value=q; el('seek').dispatchEvent(new Event('input'));},q);
    await page.waitForFunction(q=>el('time').textContent.startsWith('q'+q+' /'),q);
    await play();
    await page.waitForFunction(q=>+el('seek').value>=q+10,q);
    await play();
    if (q===121) {
      const paused=await page.evaluate(()=>+el('seek').value);
      await record('pause.json',{paused});
      const next=await page.evaluate(()=>events[2].offset+events[3].at-events[2].at);
      assert.equal(paused,1+Math.floor(next/2000));
      await play();
      await page.waitForFunction(()=>+el('seek').value>=157);
      await play();
    }
    assert.equal(await page.evaluate(n=>events[n].offset,n),sampleAt(q,24));
  }
  await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,120)));
  const stats=await page.evaluate(()=>({events,draws,rate:clock.sampleRate,baseLatency:clock.baseLatency,
    outputLatency:clock.outputLatency}));
  await record('monitor.json',{...stats,browser:browser.version()});
  assert.equal(stats.events.length,8);
  const events=stats.events;
  assert.equal(events[4].offset,events[2].offset+events[3].at-events[2].at);
  // Verify the actual output on both sides of the pause. A correct offset
  // alone cannot detect a block played after stop and replayed on resume.
  const gap=await page.evaluate(()=>{
    const from=events[3].at, to=events[4].at;
    const quiet=blocks.filter(([at])=>at>=from && at<to);
    return {from,to,count:quiet.length,continuous:quiet.every(([at],i)=>at===from+128*i),
      silent:quiet.every(([,l,r])=>!l.some(Boolean) && !r.some(Boolean))};
  });
  await record('pause-gap.json',gap);
  assert.ok(events[3].at>=events[3].issued && events[3].at-events[3].issued<2000);
  assert.ok(gap.count>0 && gap.count*128===gap.to-gap.from && gap.continuous && gap.silent);
  for(const [i,name] of ['monitor','q121','resume','q229'].entries()) {
    const pcm=Buffer.from(await page.evaluate(i=>capture(i),2*i),'base64');
    await record(name+'.wav',wav(pcm));
    const start=events[2*i].offset*4;
    if (!i) assert.equal(pcm.length,672000*4);
    const reference=original.subarray(44+start,44+start+pcm.length);
    // Chromium converts PCM16 to float. The inverse scale may differ by one LSB.
    assert.ok(pcm.length>8192);
    let peak=0;
    for(let j=0;j<pcm.length;j+=2) peak=Math.max(peak,Math.abs(pcm.readInt16LE(j)-reference.readInt16LE(j)));
    assert.ok(peak<=1,name+' peak error '+peak);
  }
  assert.deepEqual(errors,[]);
  // An exact seek to the last frame still plays that final frame once.
  await page.evaluate(()=>{ el('seek').value=336; el('seek').dispatchEvent(new Event('input')); });
  await play();
  await wait(()=>events.length===10 && el('play').textContent==='Reproduzir');
  assert.deepEqual(await page.evaluate(()=>[events[8].offset,events[8].duration]),[670000,2000]);
  await wait(()=>blocks.at(-1)[0]>=events[8].at+2000);
  const tail=Buffer.from(await page.evaluate(()=>capture(8)),'base64');
  await record('q336.wav',wav(tail));
  assert.equal(tail.length,8000);
  for(let i=0;i<tail.length;i+=2)
    assert.ok(Math.abs(tail.readInt16LE(i)-original.readInt16LE(44+670000*4+i))<=1);

  // Pause in the scheduling window with a nonzero position within the frame.
  await page.evaluate(()=>{el('seek').value=229; el('seek').dispatchEvent(new Event('input'));});
  await play();
  await wait(()=>events.length===11 && +el('seek').value>=234);
  await page.evaluate(()=>{el('play').click(); window.cancelScheduled=true; el('play').click();});
  await wait(()=>events.length===14 && blocks.at(-1)[0]>=events[12].at+1024);
  const cancelled=await page.evaluate(()=>{
    const [start,stop,scheduled,abort]=events.slice(10);
    const quiet=blocks.filter(([at])=>at>=scheduled.issued && at<scheduled.at+1024);
    return {start,stop,scheduled,abort,blocks:quiet.length,
      silent:quiet.every(([,l,r])=>!l.some(Boolean) && !r.some(Boolean))};
  });
  assert.ok(cancelled.abort.at<cancelled.scheduled.at);
  assert.ok(cancelled.blocks>=8 && cancelled.silent);
  assert.equal(cancelled.scheduled.offset,456000+cancelled.stop.at-cancelled.start.at);
  await play();
  await wait(()=>events.length===15 && +el('seek').value>=243);
  await play();
  await wait(()=>blocks.at(-1)[0]>=events[15].at);
  const resumed=await page.evaluate(()=>events[14]);
  await record('pre-start.json',{cancelled,resumed,events:await page.evaluate(()=>events.slice(8))});
  assert.equal(resumed.offset,cancelled.scheduled.offset);
  const afterAbort=Buffer.from(await page.evaluate(()=>capture(14)),'base64');
  await record('after-abort.wav',wav(afterAbort));
  assert.ok(afterAbort.length>8192);
  for(let i=0;i<afterAbort.length;i+=2)
    assert.ok(Math.abs(afterAbort.readInt16LE(i)-original.readInt16LE(44+resumed.offset*4+i))<=1);
  await page.click('#timeline-close');
  // Reconcile after losing the save response. The script runs in a separate
  // browser realm so no private monitor state can inform its decision.
  await host.exposeFunction('rpc',call);
  const {build}=await import('esbuild');
  const bundle=await build({stdin:{resolveDir:process.cwd(),contents:"export {saveSelection} from './web/timeline.js'"},
    bundle:true,globalName:'app',write:false,loader:{'.glb':'binary'}});
  await host.addScriptTag({content:bundle.outputFiles[0].text});
  const retry=await host.evaluate(async ({state,clips})=>{
    const next=structuredClone(clips);
    next[0].last++; next[1].first++;
    const lost=await app.saveSelection(async(name,args)=>{
      const result=await rpc(name,args);
      if (name==='save_low_poly_timeline') throw Error('Resposta perdida.');
      return result;
    },state,next);
    const again=await app.saveSelection(rpc,state,next);
    const missing={...lost.data};
    delete missing.audio;
    let refused=false;
    try { await app.saveSelection(async()=>missing,lost.data,clips); } catch { refused=true; }
    const conflict=await app.saveSelection(async()=>({...missing,version:3}),lost.data,next);
    return {lost,again,refused,conflict};
  },{state,clips});
  assert.match(retry.lost.notice,/confirmada/);
  assert.deepEqual(retry.again.data.audio,audio);
  assert.ok(retry.refused);
  assert.match(retry.conflict.notice,/Outra edição/);
  assert.equal(calls.filter(n=>n==='save_low_poly_timeline').length,2);
  await record('recovery.json',{retry,calls});
  const saved=await call('save_low_poly_timeline',{clips,expected_version:2});
  assert.deepEqual(saved.audio,audio);
  if (evidence) {
    for (const [tool,name] of [['export_low_poly_timeline','color'],['export_low_poly_timeline_guides','clay']]) {
      const output=await call(tool,{expected_version:3});
      await cp(output.folder,join(evidence,name),{recursive:true});
      await record(name+'.json',{index_sha256:output.index_sha256,frames:output.frames,cache:output.cache});
    }
  }

  // Observe the first frame after a live angle cut, not just steady playback.
  await page.click('#timeline-open');
  await wait(()=>el('time').textContent.startsWith('q1 /') &&
    [...el('strip').children].every(c=>c.firstChild.dataset.ready));
  await page.evaluate(()=>{
    window.clock=null; // The dialog closed the previous context. Ignore draws before the new one starts.
    events.length=blocks.length=draws.length=0;
    window.changeCamera=()=>{
      const select=el('list').querySelector('[aria-label="Câmera do trecho 7"]');
      select.selectedIndex=select.selectedIndex ? 0 : 1;
      select.dispatchEvent(new Event('change'));
    };
    el('multi').open=true;
    el('seek').value=126;
    el('seek').dispatchEvent(new Event('input'));
    const observer=new MutationObserver(()=>{
      if (events.length!==1 || +el('seek').value!==126) return;
      observer.disconnect();
      el('angles').querySelector('button:enabled').click();
    });
    observer.observe(el('time'),{childList:true});
  });
  await wait(()=>el('angles').querySelector('button:enabled') && +el('seek').value===126);
  await play();
  await wait(()=>events.length===3 && +el('seek').value>=145);
  await play();
  await page.evaluate(()=>{
    el('multi').open=false;
    el('seek').value=229;
    el('seek').dispatchEvent(new Event('input'));
  });
  await wait(()=>el('time').textContent.startsWith('q229 /'));
  await play();
  await wait(()=>events.length===5 && +el('seek').value>=234);
  const paused=await page.evaluate(()=>{
    el('play').click();
    const q=+el('seek').value;
    changeCamera();
    return q;
  });
  await wait(()=>el('status').textContent.includes('versão 5'));
  assert.deepEqual(await page.evaluate(()=>[+el('seek').value,el('play').textContent,events.length]),
    [paused,'Reproduzir',6]);
  await play();
  await wait(()=>events.length===7 && +el('seek').value>=242);
  await page.evaluate(()=>changeCamera());
  await wait(()=>events.length===9 && +el('seek').value>=251);
  assert.match(await page.textContent('#timeline-status'),/versão 6/);
  filtered=true;
  const reads=calls.filter(n=>n==='get_low_poly_timeline_audio').length;
  await page.evaluate(()=>changeCamera());
  await wait(()=>el('status').textContent.includes('versão 7'));
  assert.ok(await page.isDisabled('#timeline-play'));
  assert.equal(calls.filter(n=>n==='get_low_poly_timeline_audio').length,reads);
  const cameras=await page.evaluate(()=>({events,draws,status:el('status').textContent}));
  await record('cameras.json',{paused,...cameras});
  assert.equal(cameras.events.length,10);
  assert.equal(cameras.events[4].offset,456000);
  for (const i of [2,6,8]) {
    const [before,stop,restart]=cameras.events.slice(i-2,i+1);
    assert.equal(restart.offset,before.offset+stop.at-before.at);
    const first=cameras.draws.find(d=>d.at>=restart.at);
    assert.equal(first.frame,1+Math.floor(restart.offset/2000));
    assert.ok(first.at-restart.at<2000);
    const pcm=Buffer.from(await page.evaluate(i=>capture(i),i),'base64');
    await record('troca-'+i+'.wav',wav(pcm));
    const reference=original.subarray(44+restart.offset*4);
    assert.ok(pcm.length>8192);
    let peak=0;
    for(let j=0;j<pcm.length;j+=2) peak=Math.max(peak,Math.abs(pcm.readInt16LE(j)-reference.readInt16LE(j)));
    assert.ok(peak<=1,'camera '+i+' peak error '+peak);
  }
  assert.equal(cameras.draws.find(d=>d.at>=cameras.events[2].at).frame,126);
  filtered=false;
  const newer=await call('save_low_poly_timeline',{clips,expected_version:7});
  const saves=calls.filter(n=>n==='save_low_poly_timeline').length;
  await page.evaluate(()=>changeCamera());
  await wait(()=>el('status').textContent.includes('Outra edição'));
  assert.equal(calls.filter(n=>n==='save_low_poly_timeline').length,saves);
  assert.equal(await page.evaluate(()=>events.length),10);
  assert.deepEqual(await call('get_low_poly_timeline'),newer);
  assert.deepEqual(newer.audio,audio);

  // Hold a real second source until the camera edit is confirmed. Compare the
  // program pixels to a direct seek with the same scene already in memory.
  const second=await call('create_low_poly_scene',{scene:{name:'moving',width:320,height:180,
    insertion_appearance:'color',appearance:'color',animation:{frames:336,fps:24},
    camera:{location:[0,-4,2],target:[0,0,0]},cameras:[{id:'side',name:'Side',location:[4,0,2],target:[0,0,0]}],
    objects:[{id:'box',kind:'cube',location:[-1,0,0],color:'#2266bb',
      keyframes:[{frame:229,location:[-1,0,0]},{frame:250,location:[1,0,0]}]}]}});
  const twoScenes=clips.map((c,i)=>i<5 ? c : {...c,scene_id:second.scene_id,revision:second.revision});
  await call('save_low_poly_timeline',{clips:twoScenes,expected_version:8});
  delayedScene=second.scene_id;
  const angle=page.locator('[aria-label="Câmera do trecho 6"]');
  const seek=q=>page.evaluate(q=>{
    el('seek').value=q;
    el('seek').dispatchEvent(new Event('input'));
  },q);
  const ready=q=>page.waitForFunction(q=>el('time').textContent.startsWith('q'+q+' /') &&
    +el('seek').value===q,q);
  const frames={};
  async function snapshot(label) {
    const {png,...state}=await page.evaluate(()=>({
      png:el('screen').toDataURL().split(',')[1],time:el('time').textContent,
      frame:+el('seek').value,playing:el('play').textContent,status:el('status').textContent,
      camera:el('list').querySelector('[aria-label="Câmera do trecho 6"]').value,
      angles:[...el('angles').querySelectorAll('button:enabled')].map(b=>b.textContent),
      events:events.length
    }));
    const bytes=Buffer.from(png,'base64');
    await record(label+'.png',bytes);
    frames[label]={...state,sha256:sha(bytes)};
    return frames[label];
  }
  async function coldSeek(previous) {
    pendingImage=Promise.withResolvers();
    await page.click(await page.isVisible('#timeline-refresh') ? '#timeline-refresh' : '#timeline-open');
    await ready(1);
    await seek(121);
    await ready(121);
    if (previous) await seek(previous);
    await seek(229);
    await host.waitForTimeout(250);
    assert.notEqual(pendingImage.id,undefined);
  }
  async function releaseImage() {
    // Even on a version conflict the superseded reply must reach the iframe
    // before we inspect the final canvas.
    await page.evaluate(id=>{
      window.received=false;
      window.addEventListener('message',function delivered({data}) {
        if (data?.id!==id) return;
        window.removeEventListener('message',delivered);
        window.received=true;
      });
    },pendingImage.id);
    pendingImage.resolve();
    await wait(()=>window.received);
  }
  await coldSeek();
  await angle.selectOption('');
  await wait(()=>el('status').textContent.includes('versão 10'));
  const waiting=await snapshot('pending');
  assert.equal(waiting.frame,229);
  assert.equal(waiting.playing,'Reproduzir');
  assert.equal(waiting.events,10);
  await releaseImage();
  await ready(229);
  const confirmed=await snapshot('confirmed');
  assert.equal(confirmed.camera,'');
  assert.match(confirmed.time,/trecho 6/);
  await wait(()=>[...el('strip').children].every(c=>c.firstChild.dataset.ready));
  assert.equal((await snapshot('settled')).sha256,confirmed.sha256);
  await play();
  await wait(()=>events.length===11 && +el('seek').value>=233);
  await play();
  assert.equal(await page.evaluate(()=>events[10].offset),456000);
  await seek(121);
  await ready(121);
  assert.notEqual((await snapshot('first-scene')).sha256,confirmed.sha256);
  await seek(229);
  await ready(229);
  assert.equal((await snapshot('warm')).sha256,confirmed.sha256);
  await seek(250);
  await ready(250);
  assert.notEqual((await snapshot('other-frame')).sha256,confirmed.sha256);
  await seek(229);
  await ready(229);
  await angle.selectOption('side');
  await wait(()=>el('status').textContent.includes('versão 11') &&
    [...el('strip').children].every(c=>c.firstChild.dataset.ready));
  const side=await snapshot('other-angle');
  assert.equal(side.frame,229);
  assert.notEqual(side.sha256,confirmed.sha256);
  await coldSeek(250);
  filtered=true;
  const beforeReads=calls.filter(n=>n==='get_low_poly_timeline_audio').length;
  await angle.selectOption('');
  await wait(()=>el('status').textContent.includes('versão 12'));
  assert.ok(await page.isDisabled('#timeline-play'));
  await releaseImage();
  await ready(229);
  await wait(()=>[...el('strip').children].every(c=>c.firstChild.dataset.ready));
  assert.equal((await snapshot('last-seek')).sha256,confirmed.sha256);
  assert.equal(calls.filter(n=>n==='get_low_poly_timeline_audio').length,beforeReads);
  filtered=false;
  await coldSeek();
  const current=await call('save_low_poly_timeline',{clips,expected_version:12});
  const writeCount=calls.filter(n=>n==='save_low_poly_timeline').length;
  await angle.selectOption('side');
  await wait(()=>el('status').textContent.includes('Outra edição'));
  await ready(229);
  const conflict=await snapshot('conflict');
  assert.notEqual(conflict.sha256,confirmed.sha256);
  await releaseImage();
  await wait(()=>[...el('strip').children].every(c=>c.firstChild.dataset.ready));
  assert.equal((await snapshot('after-late-reply')).sha256,conflict.sha256);
  assert.equal(calls.filter(n=>n==='save_low_poly_timeline').length,writeCount);
  assert.equal(await page.evaluate(()=>events.length),12);
  assert.deepEqual(await call('get_low_poly_timeline'),current);
  await record('pending-seek.json',{frames,playback:await page.evaluate(()=>events.slice(10))});

  // A paused transport still owes the picture, but never a delayed audio start.
  await call('save_low_poly_timeline',{clips:twoScenes,expected_version:13});
  await page.evaluate(()=>el('multi').open=true);
  await wait(()=>el('angles').querySelector('button:enabled'));
  async function interrupt() {
    await page.evaluate(async ()=>{
      el('play').click();
      if (el('play').textContent!=='Pausar') throw Error('Playback did not arm');
      await new Promise(resolve=>setTimeout(resolve,170));
      el('play').click();
    });
  }
  async function checkPause(label,version,target,reference) {
    await coldSeek(250);
    await angle.selectOption(target);
    await page.waitForFunction(v=>el('status').textContent.includes('versão '+v),version);
    const count=await page.evaluate(()=>events.length);
    await interrupt();
    const pending=await snapshot(label+'-pending');
    assert.equal(pending.frame,229);
    assert.equal(pending.playing,'Reproduzir');
    assert.deepEqual(pending.angles,[]);
    await releaseImage();
    await ready(229);
    await wait(()=>[...el('strip').children].every(c=>c.firstChild.dataset.ready));
    const paused=await snapshot(label);
    assert.equal(paused.events,count);
    assert.equal(paused.playing,'Reproduzir');
    assert.equal(paused.camera,target);
    assert.deepEqual(paused.angles,[target ? 'Principal' : 'Side']);
    assert.equal(paused.sha256,reference.sha256);
  }
  await checkPause('paused',15,'',confirmed);
  await play();
  await wait(()=>events.length===13 && +el('seek').value>=233);
  await play();
  assert.equal(await page.evaluate(()=>events[12].offset),456000);

  // Closing invalidates the paused draw even after the source is released.
  await coldSeek(250);
  await interrupt();
  await page.click('#timeline-close');
  await wait(()=>el('preview').hidden);
  await releaseImage();
  const closed=await page.evaluate(()=>({hidden:el('preview').hidden,width:el('screen').width,
    time:el('time').textContent,angles:el('angles').childElementCount,
    strip:el('strip').childElementCount,events:events.length}));
  assert.deepEqual(closed,{hidden:true,width:1,time:'',angles:0,strip:0,events:14});
  await call('save_low_poly_timeline',{clips:twoScenes,remove_audio:true,expected_version:15});
  await checkPause('paused-silent',17,'',confirmed);
  await record('pending-pause.json',{frames,closed,playback:await page.evaluate(()=>events.slice(12))});
  await t.test('anotar na pausa que cruza o corte usa os pixels e a câmera de chegada', async () => {
    await call('save_low_poly_timeline',{clips,audio_id:audio.id,expected_version:17});
    await page.click('#timeline-refresh');
    await wait(()=>el('status').textContent.includes('versão 18') && !el('play').disabled);
    await seek(37);
    await ready(37);
    const arrival=await page.evaluate(()=>el('screen').toDataURL());
    await seek(36);
    await ready(36);
    assert.notEqual(await page.evaluate(()=>el('screen').toDataURL()),arrival);
    // Keep the actual audio source, decoding and scheduling. For this last
    // pause only, freeze the observed clock 208 samples before the cut.
    // The three scheduled 128-sample blocks must move the picture into Q37.
    const before=await page.evaluate(()=>{
      const create=AudioContext.prototype.createBufferSource;
      AudioContext.prototype.createBufferSource=function() {
        const source=create.call(this), start=source.start.bind(source);
        source.start=(when,...args)=>{
          start(when,...args);
          Object.defineProperty(this,'currentTime',{value:when+1792/48000,configurable:true});
          AudioContext.prototype.createBufferSource=create;
        };
        return source;
      };
      return events.length;
    });
    await play();
    await page.waitForFunction(n=>events.length===n+1,before);
    const paused=await page.evaluate(()=>{
      el('review').click();
      const [start,stop]=events.slice(-2);
      delete clock.currentTime;
      return {open:document.getElementById('review-dialog').open,
        sample:start.offset+stop.at-start.at,frame:+el('seek').value};
    });
    assert.deepEqual(paused,{open:false,sample:sampleAt(37,24)+176,frame:37});
    await ready(37);
    await page.click('#timeline-review');
    await wait(()=>document.getElementById('review-dialog').open);
    assert.equal(await page.evaluate(()=>document.getElementById('review-picture').toDataURL()),arrival);
    await page.fill('#review-text','Conferir a entrada da câmera lateral');
    await page.click('#review-save');
    await page.locator('#review-items button').waitFor();
    const notes=await call('list_low_poly_review_notes',{project:state.project});
    assert.equal(notes.total,1);
    const [{anchor,origin}]=notes.items;
    assert.deepEqual([anchor.frame,anchor.clip,anchor.camera,origin.source_frame,anchor.timeline_version],
      [37,1,'side',37,18]);
    await page.click('#review-close');
    assert.equal(await page.evaluate(()=>events.length),before+2);
    assert.equal(await page.evaluate(()=>el('play').textContent),'Reproduzir');
  });
  assert.deepEqual(errors,[]);
});
