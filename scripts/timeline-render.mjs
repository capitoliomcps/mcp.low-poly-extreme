// Versioned edits. Only immutable, checksummed samples survive the private job.
import {createHash, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createReadStream} from 'node:fs';
import {access, mkdir, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {composite} from '../web/transition.js';
import {encodeDepthPNG} from './render-depth.mjs';
import {verifyTimeline,verifyVisualOrder,verifyMovingDetail} from './verify-video.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const key = fields => sha(JSON.stringify(fields));
const padded = (n,width=3) => String(n).padStart(width,'0');
const cameraKey = id => id ? 'camera:'+id : 'camera';
async function digest(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

// Hash the actual bundled JS, assets, local vehicles and baked tracks. Keep
// the active lens independent of unused named views in directed scenes.
export function dependencies(html, runtime) {
  const tag = '<script id="scene-spec" type="application/json">';
  const split = html.indexOf(tag), end = html.indexOf('</script>',split);
  if (split < 0 || end < 0) throw Error('Prévia sem especificação.');
  const spec = JSON.parse(html.slice(split+tag.length,end));
  const {camera,cameras,active_camera,lighting,sky_color,fog_density,depth,width,height,...body} = spec;
  const bundle = sha(html.slice(0,split)+html.slice(end));
  const world = key([runtime,bundle,body]);
  return (id,frame,mode) => {
    const state = key([world,frame]);
    const view = id ? cameras?.find(c=>c.id===id) : camera;
    const settings = mode==='depth' ? depth : mode==='ids' ? null : [lighting,sky_color,fog_density];
    const image = key([state,id,view,width,height,settings,mode,
      spec.direction ? null : active_camera]);
    return {state,image};
  };
}

async function read(cache,id) {
  let data;
  try { data = await readFile(join(cache,id)); }
  catch (error) { if (error.code==='ENOENT') return; throw error; }
  const split = data.indexOf(10);
  if (split < 0 || split > 1024*1024) return;
  let header;
  try { header = JSON.parse(data.toString('utf8',0,split)); } catch { return; }
  const bytes = data.subarray(split+1);
  if (!header || header.id !== id || header.hash !== sha(bytes) ||
      header.check !== key([id,header.hash,header.meta])) return;
  return {bytes,hash:header.hash,meta:header.meta};
}

async function store(cache,id,bytes,meta=null) {
  const hash = sha(bytes);
  const header = JSON.stringify({id,hash,meta,check:key([id,hash,meta])})+'\n';
  const tmp = join(cache,'.'+randomUUID());
  try {
    await writeFile(tmp,Buffer.concat([Buffer.from(header),bytes]),{flag:'wx'});
    await rename(tmp,join(cache,id));
  } finally { await rm(tmp,{force:true}); }
  return {bytes,hash,meta};
}

async function frameData(cache,ref) {
  const result = await read(cache,ref.key);
  if (result?.hash !== ref.sha256) throw Error('Quadro alterado durante a exportação.');
  return result.bytes;
}

// One PNG in flight. A second pass compares decoded pixels to the ordered
// originals, including both sides of each transition, without holding a movie.
async function pipeFrames(cache,refs,args,check,cwd) {
  const bin=process.env.LOW_POLY_FFMPEG || 'ffmpeg';
  const ff = spawn(bin.includes('/') ? resolve(bin) : bin,args,{cwd,stdio:['pipe','pipe','pipe']});
  let failure, log='', stdout='';
  const closed = new Promise(done=>ff.once('close',done));
  ff.on('error',e=>{failure=e;});
  ff.stdin.on('error',e=>{failure??=e;});
  ff.stderr.on('data',d=>{log=(log+d).slice(-2000);});
  ff.stdout.on('data',d=>{stdout+=d;});
  try {
    for (const ref of refs) {
      await check();
      if (failure) throw failure;
      const png = await frameData(cache,ref);
      await new Promise((done,reject)=>ff.stdin.write(png,e=>e ? reject(e) : done()));
    }
    ff.stdin.end();
    if (await closed !== 0 || failure) throw failure ?? Error('FFmpeg falhou.');
    return stdout;
  } catch (error) {
    ff.stdin.destroy();
    if (ff.exitCode === null) ff.kill();
    await closed;
    if (failure?.code==='ENOENT') throw Error('FFmpeg indisponível. Configure LOW_POLY_FFMPEG.');
    throw Error('Falha no FFmpeg: '+(log.trim() || error.message));
  }
}

async function movie(out,stem,refs,request,check) {
  const video = stem+'.mp4', path = join(out,video);
  const {cache,fps,width,height} = request;
  const frames = refs.length;
  const input = ['-v','error','-nostdin','-xerror','-framerate',String(fps),'-f','image2pipe','-vcodec','png','-i','pipe:0'];
  const audio = stem==='scene' && request.audio;
  if (audio && await digest(audio.input)!==audio.sha256) throw Error('Áudio divergente na montagem.');
  const soundtrack = audio ? ['-i',audio.input,'-map','0:v:0','-map','1:a:0','-c:a','copy'] : [];
  await pipeFrames(cache,refs,[...input,...soundtrack,'-c:v','libx264','-preset','fast','-crf','16',
    '-pix_fmt','yuv420p','-movie_timescale',String(audio ? fps*48000 : fps*1000),'-movflags','+faststart',path],check);
  const hash = await digest(path);
  const probe = await verifyTimeline(path,{frames,fps,width,height,audio:!!audio});
  // Split decoded and reference streams only inside FFmpeg. Offsets of one
  // frame compare each adjacent pair in both directions without a movie buffer.
  const graph = frames===1 ? '[0:v]format=yuv420p[ref];[1:v][ref]psnr=stats_file=-:shortest=1' : [
    '[0:v]format=yuv420p,split=3[r][r0][r1]',
    '[1:v]split=3[d][d0][d1]',
    '[r1]trim=start_frame=1,setpts=PTS-STARTPTS[next]',
    '[d1]trim=start_frame=1,setpts=PTS-STARTPTS[later]',
    '[d0][next]psnr=stats_file=forward:shortest=1,nullsink',
    '[later][r0]psnr=stats_file=backward:shortest=1,nullsink',
    '[d][r]psnr=stats_file=-:shortest=1'
  ].join(';');
  const scratch=await mkdtemp(join(out,'.order-'));
  let psnr;
  try {
    const stats=await pipeFrames(cache,refs,[...input,'-i',resolve(path),'-filter_complex',graph,
      '-f','null','-'],check,scratch);
    const log=name=>frames===1 ? '' : readFile(join(scratch,name),'utf8');
    const details=[];
    psnr=verifyVisualOrder(stats,await log('forward'),await log('backward'),frames,details);
    for (const pair of details) {
      // Seek midway between PTS so timestamp rounding cannot skip the first
      // sample. The time base and every presentation timestamp were checked.
      const start=Math.max(0,(pair.index-.5)/fps);
      const luma='[0:v]format=yuv420p,extractplanes=y[r];'+
        '[1:v]setpts=PTS-STARTPTS,extractplanes=y[d];[r][d]hstack=shortest=1';
      await pipeFrames(cache,refs.slice(pair.index,pair.index+2),[...input,
        '-ss',String(start),'-i',resolve(path),'-filter_complex',luma,
        '-frames:v','2','-pix_fmt','gray','-f','rawvideo','-y','detail.y'],check,scratch);
      verifyMovingDetail(await readFile(join(scratch,'detail.y')),width,height,pair);
    }
  } finally { await rm(scratch,{recursive:true,force:true}); }
  if (psnr.length!==frames || psnr.some(x=>x!==null && !(x>=28)) || await digest(path)!==hash)
    throw Error('MP4 divergente dos quadros da montagem: '+video);
  const inputs=request.clips.map(c=>c.html_sha256);
  return {video,frames,sha256:hash,probe,psnr_db:psnr,refs_sha256:key([inputs,refs.map(r=>[r.key,r.sha256])])};
}

async function blend(page,request,row,refs) {
  const {effect,step,duration} = row;
  const images = [];
  for (const ref of refs) images.push((await frameData(request.cache,ref)).toString('base64'));
  return Buffer.from(await page.evaluate(async ({effect,step,duration,images})=>{
    const [a,b] = await Promise.all(images.map(async bytes=>{
      const image = new Image();
      image.src='data:image/png;base64,'+bytes;
      await image.decode();
      return image;
    }));
    const canvas=document.createElement('canvas');
    canvas.width=a.width; canvas.height=a.height;
    window.mixFrames(canvas.getContext('2d'),a,b,effect,step,duration);
    return canvas.toDataURL().split(',')[1];
  },{images,effect,step,duration}),'base64');
}

async function open(context,html,request,mode,report) {
  const page = await context.newPage();
  // Execute the same bytes used to derive the cache keys. Never navigate
  // back to the mutable input path after validating it.
  await page.addInitScript(mask=>{
    window.lowPolySequence=true;
    window.lowPolyMask=mask;
  },mode==='ids');
  // The embedded UAL loader needs WebCrypto. Supply a secure origin entirely
  // in memory, with networking disabled and all other requests blocked.
  const document='https://timeline.invalid/scene.html';
  await page.route(document,route=>route.fulfill({body:html,contentType:'text/html; charset=utf-8'}));
  await page.goto(document+'#capture');
  await page.waitForFunction(()=>window.lowPolyReady || window.lowPolyError);
  const {renderer,metadata,opening} = await page.evaluate(mode=>{
    if (window.lowPolyError) throw Error(window.lowPolyError);
    if (!window.lowPolySequenceFrame) throw Error('Reconstrua a prévia para a montagem.');
    window.lowPolySetViewMode(mode);
    const gl=document.querySelector('#viewport').getContext('webgl2');
    const ext=gl.getExtension('WEBGL_debug_renderer_info');
    return {opening:window.lowPolySequenceEvaluations(),metadata:window.lowPolyMetadata,renderer:ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)};
  },mode);
  if (!/swiftshader/i.test(renderer) || report.renderer && renderer!==report.renderer)
    throw Error('SwiftShader indisponível ou alterado.');
  report.renderer=renderer;
  report.cache.opening_evaluations+=opening;
  if (['width','height','fps'].some(k=>metadata[k]!==request[k])) throw Error('Formato divergente.');
  return page;
}

async function draw(page,frame,camera,world,mode) {
  const {png,depth,world:sample,...meta}=await page.evaluate(args=>{
    const result=window.lowPolySequenceFrame(args);
    const canvas=document.querySelector('#viewport');
    const gl=canvas.getContext('webgl2');
    if (args.mode==='depth') {
      const {values,...settings}=window.lowPolyReadDepth16();
      const bytes=new Uint16Array(values);
      const raw=new Uint8Array(bytes.buffer);
      let text='';
      for (let i=0;i<raw.length;i+=32768) text+=String.fromCharCode(...raw.subarray(i,i+32768));
      result.depth=btoa(text);
      result.settings=settings;
    } else result.png=canvas.toDataURL('image/png').split(',')[1];
    if (gl.isContextLost()) throw Error('Contexto WebGL perdido.');
    return result;
  },{frame,camera:cameraKey(camera),world,mode});
  let bytes;
  if (depth) {
    const raw=Buffer.from(depth,'base64');
    bytes=encodeDepthPNG(meta.settings.width,meta.settings.height,new Uint16Array(raw.buffer,raw.byteOffset,raw.length/2));
  } else bytes=Buffer.from(png,'base64');
  return {bytes,meta,sample};
}

export async function renderTimeline(request,out,mode,shots,progressFile,startBrowser,progress) {
  const {cache,clips,map}=request;
  const check=async ()=>{
    if (!progressFile) return;
    try { await access(join(dirname(progressFile),'cancel')); }
    catch (e) { if (e.code==='ENOENT') return; throw e; }
    throw Error('Exportação cancelada.');
  };
  const counters={viewers:0,images:0,image_hits:0,world_restores:0,opening_evaluations:0,evaluations:0,mixes:0,mix_hits:0};
  const passes=[mode,...(request.depth?['depth']:[]),...(request.masks?['ids']:[])];
  const report={frames:map.length,passes,html_sha256:[],cache:counters,shots:[],output:[],files:[],auxiliary:[]};
  // One interval per layer (in shot order), including cache I/O and any
  // lazy viewer startup. Encoding and decoded verification are separate.
  report.capture_ms={};
  if (request.audio) report.audio_sha256=request.audio.sha256;
  const total=clips.reduce((n,c)=>n+c.last-c.first+1,0)*passes.length;
  let done=0;
  await mkdir(cache,{recursive:true});
  const browser=await startBrowser();
  try {
    report.browser=browser.version();
    report.engine=key(await Promise.all([import.meta.url,'./render-depth.mjs','../web/transition.js']
      .map(async path=>sha(await readFile(new URL(path,import.meta.url))))));
    const context=await browser.newContext({offline:true,deviceScaleFactor:1});
    await context.route(/^https?:/i, route=>route.abort());
    // Identify the actual backend before looking up pixels. A fully warm
    // edit can be encoded and verified without constructing any scene.
    const mixer=await context.newPage();
    report.renderer=await mixer.evaluate(()=>{
      const gl=document.createElement('canvas').getContext('webgl2');
      const ext=gl?.getExtension('WEBGL_debug_renderer_info');
      return ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
    });
    if (!/swiftshader/i.test(report.renderer)) throw Error('SwiftShader indisponível.');
    let page,current,keys,html,identity;
    const close=async ()=>{
      if (!page) return;
      await page.evaluate(()=>window.lowPolySequenceDispose());
      await page.close();
      page=null;
    };
    for (const pass of passes) {
      report.capture_ms[pass]=[];
      for (const [i,clip] of clips.entries()) {
        const stem='shot-'+padded(i+1);
        const refs=[];
        await check();
        if (current!==clip.input) {
          await close();
          current=clip.input;
          html=await readFile(current);
          identity=sha(html);
          keys=dependencies(html.toString('utf8'),[report.engine,report.browser,report.renderer]);
        }
        if (identity!==clip.html_sha256) throw Error('HTML divergente no plano '+stem);
        report.html_sha256[i]=identity;
        if (pass!==mode) await mkdir(join(out,stem,pass),{recursive:true});
        for (let frame=clip.first;frame<=clip.last;frame++) {
          await check();
          const start=performance.now();
          const {state,image}=keys(clip.camera,frame,pass);
          let item=await read(cache,image);
          if (item) counters.image_hits++;
          else {
            if (!page) {
              page=await open(context,html,request,pass,report);
              counters.viewers++;
            }
            const world=await read(cache,state);
            const result=await draw(page,frame,clip.camera,world && JSON.parse(world.bytes),pass);
            counters.images++;
            counters.evaluations+=result.meta.evaluations;
            if (result.meta.restored) counters.world_restores++;
            if (result.sample) await store(cache,state,Buffer.from(JSON.stringify(result.sample)));
            item=await store(cache,image,result.bytes,result.meta);
          }
          const ref={frame,pass,shot:i+1,camera:clip.camera??null,key:image,world:state,sha256:item.hash,pose:item.meta.pose};
          if (pass===mode) refs.push(ref);
          else {
            const name=stem+'/'+pass+'/'+padded(frame-clip.first+1,6)+'.png';
            await writeFile(join(out,name),item.bytes);
            if (!report[pass]) report[pass]={};
            report[pass][stem] ??= item.meta.settings ?? item.meta.legend;
            report.auxiliary.push({...ref,file:name,settings:item.meta.settings});
          }
          report.capture_ms[pass].push(performance.now()-start);
          await progress({phase:pass,frame:++done,total_frames:total,percent:75*done/total});
        }
        if (pass===mode) report.shots.push(refs);
      }
      await close();
    }
    await mixer.evaluate('window.mixFrames = '+composite.toString());
    for (const row of map) {
      await check();
      const refs=row.layers.map(({index,frame})=>report.shots[index][frame-clips[index].first]);
      if (refs.length===1) report.output.push(refs[0]);
      else {
        const id=key([refs.map(r=>r.key),row.effect,row.step,row.duration]);
        let item=await read(cache,id);
        if (item) counters.mix_hits++;
        else {
          counters.mixes++;
          item=await store(cache,id,await blend(mixer,request,row,refs));
        }
        report.output.push({key:id,sha256:item.hash});
      }
    }
  } finally { await browser.close(); }
  const movies=shots ? report.shots.map((refs,i)=>['shot-'+padded(i+1),refs]) : [];
  movies.push(['scene',report.output]);
  for (const [i,[stem,refs]] of movies.entries()) {
    await progress({phase:'FFmpeg '+stem,percent:75+24*i/movies.length});
    report.files.push(await movie(out,stem,refs,request,check));
  }
  await check();
  await writeFile(join(out,'render.json'),JSON.stringify(report));
}
