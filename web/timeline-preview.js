import { sampleAt, soundtrack } from './timeline-audio.js';
import { composite } from './transition.js';
import { createScene } from './scene.js';
import { preloadRiders } from './rider.js';
import { editorialFrameAt } from './transport-clock.js';

// Inclusive displayed-video clock. Apply editorial reversal only inside each viewer.
export function frameSources(edit,n) {
  if (!Number.isInteger(n) || n < 1 || n > edit.frames) throw RangeError('Quadro fora da montagem.');
  const i = edit.clips.findLastIndex(c => n >= c.start_frame);
  const sample = index => {
    const c = edit.clips[index];
    return {index,scene_id:c.scene_id,revision:c.revision,camera:c.active_camera,frame:c.first+n-c.start_frame};
  };
  const current = sample(i);
  return i && n <= edit.clips[i-1].end_frame ? [sample(i-1),current] : [current];
}

// The program and up to four angle monitors share the same saved scene data.
export function attachPreview(el, call, unpack, move, cut) {
  let data, writable, ticket = 0, frame = 1, playing = false, timer;
  let picturePending = false, readyFrame;
  const outgoing = document.createElement('canvas'), incoming = document.createElement('canvas');
  const sound = soundtrack(call);
  const cache = new Map();
  // Even for the same revision and camera, the two clocks need independent scene state.
  let program = {}, previous = {};
  const strip = el('strip'), screen = el('screen'), seek = el('seek'), play = el('play');
  const multi = el('multi'), grid = el('angles'), more = el('more');
  let page = 0, group, slots = [];
  function releaseAngles() {
    for (const {viewer} of slots) {
      viewer.dispose();
      viewer.renderer.forceContextLoss();
    }
    slots = [];
    group = null;
    grid.replaceChildren();
    more.hidden = true;
  }
  function compare(spec,clip,i,n,authored) {
    const cameras = [null,...clip.cameras];
    if (!multi.open || cameras.length === 1) {
      releaseAngles();
      if (multi.open) grid.textContent = 'Adicione outra câmera à cena para comparar.';
      return;
    }
    if (page*4 >= cameras.length) page = 0;
    const key = [clip.scene_id,clip.revision,page].join('/');
    if (group !== key) {
      releaseAngles();
      more.hidden = cameras.length <= 4;
      const scale = Math.min(1,224/Math.max(spec.width,spec.height));
      for (const camera of cameras.slice(page*4,page*4+4)) {
        const canvas = document.createElement('canvas');
        const button = document.createElement('button');
        button.type = 'button';
        button.append(canvas, spec.cameras.find(c => c.id === camera)?.name ?? 'Principal');
        const viewer = createScene(canvas,{...spec,active_camera:camera,
          width:Math.round(spec.width*scale),height:Math.round(spec.height*scale)});
        slots.push({viewer,button,camera});
        grid.append(button);
      }
      group = key;
    }
    for (const {viewer,button,camera} of slots) {
      viewer.draw(authored);
      button.disabled = !writable || camera === (clip.active_camera ?? null);
      button.onclick = writable ? () => cut(i,n,camera) : null;
    }
  }
  function changePage(next) {
    page = next;
    if (!multi.open) releaseAngles();
    if (data && !playing) show(frame,ticket,true);
  }
  multi.ontoggle = () => changePage(0);
  more.onclick = () => changePage(page+1);
  function pause() {
    ticket++;
    clearTimeout(timer);
    sound.stop();
    if (playing && data?.audio) {
      // The last scheduled samples can take the paused picture over a cut.
      const stopped = Math.min(data.frames,Math.ceil((sound.sample()+1)*data.fps/48000));
      if (stopped !== frame) {
        seek.value = frame = stopped;
        picturePending = true;
      }
    }
    const transport = {frame,playing};
    playing = false;
    play.textContent = 'Reproduzir';
    return transport;
  }
  function clear() {
    readyFrame = undefined;
    pause();
    sound.clear();
    releaseAngles();
    cache.clear();
    for (const slot of [program,previous]) {
      slot.view?.dispose();
      slot.view?.renderer.forceContextLoss();
      slot.surface = slot.view = slot.angle = null;
    }
    data = null;
    picturePending = false;
    strip.replaceChildren();
    screen.width = 1;
    el('time').textContent = '';
    el('preview').hidden = true;
  }
  async function draw(clip, local, target, id, slot = program) {
    const {scene_id,revision,active_camera} = clip;
    const key = scene_id+'/'+revision;
    let pending = cache.get(key);
    if (!pending) {
      pending = call('get_low_poly_timeline_source',{project:data.project,scene_id,revision})
        .then(unpack).then(async spec => { await preloadRiders(spec); return spec; });
      cache.set(key,pending);
      if (cache.size > 4) cache.delete(cache.keys().next().value);
      pending.catch(() => { if (cache.get(key) === pending) cache.delete(key); });
    }
    const spec = await pending;
    if (ticket !== id) return;
    const directedAudio = data.audio && spec.direction;
    const next = directedAudio ? key : key+'/'+(active_camera ?? '');
    // While following sound, reuse the two existing views across straight cuts.
    // A directed source can switch cameras without rebuilding its world.
    if (data.audio && slot === program && slot.angle !== next && slot.angle && target !== incoming) {
      [program,previous] = [previous,program];
      slot = program;
    }
    const surface = slot.surface ??= document.createElement('canvas');
    if (slot.angle !== next) {
      slot.view?.dispose();
      slot.angle = null;
      const scale = Math.min(1,480/Math.max(spec.width,spec.height));
      slot.view = createScene(surface,{...spec,active_camera,width:Math.round(spec.width*scale),height:Math.round(spec.height*scale)});
      slot.angle = next;
    }
    const camera = active_camera ? 'camera:'+active_camera : 'camera';
    slot.view.draw(editorialFrameAt(local,spec.animation.editorial_reverse),directedAudio ? camera : undefined);
    if (target.width !== surface.width || target.height !== surface.height) {
      target.width = surface.width;
      target.height = surface.height;
    }
    target.getContext('2d').drawImage(surface,0,0);
    return spec;
  }
  async function show(n, id, thumbnails = false, beginSound = null) {
    if (id !== ticket) return;
    readyFrame = undefined;
    try {
      const start = performance.now();
      const layers = frameSources(data,n);
      const {index:i,frame:local} = layers.at(-1);
      const clip = data.clips[i];
      const step = n-clip.start_frame;
      const blending = layers.length === 2;
      if (blending) {
        await draw(data.clips[layers[0].index],layers[0].frame,outgoing,id,previous);
        if (id !== ticket) return;
      }
      const spec = await draw(clip,local,blending ? incoming : screen,id);
      if (id === ticket && blending) {
        screen.width = incoming.width;
        screen.height = incoming.height;
        composite(screen.getContext('2d'),outgoing,incoming,clip.transition,step,clip.transition_frames);
      }
      if (id !== ticket) return;
      compare(spec,clip,i,n,editorialFrameAt(local,spec.animation.editorial_reverse));
      seek.value = frame = n;
      if (beginSound) {
        picturePending = true;
        await beginSound();
        if (id !== ticket) return;
      }
      picturePending = false;
      readyFrame = frame;
      el('time').textContent = 'q'+frame+' / '+data.frames+' · trecho '+(i+1);
      [...strip.children].forEach((b,j) => b.setAttribute('aria-current',String(i===j)));
      if (playing) {
        if (data.audio) return followAudio(id);
        if (n === data.frames) { pause(); return fillStrip(ticket); }
        timer = setTimeout(() => show(n+1,id),Math.max(0,1000/data.fps-(performance.now()-start)));
      } else if (thumbnails) await fillStrip(id);
    } catch (e) {
      if (id === ticket) { pause(); el('time').textContent = e.message; }
    }
  }
  async function fillStrip(id) {
    for (const [j,c] of data.clips.entries()) {
      if (id !== ticket) return;
      const thumb = strip.children[j].firstChild;
      if (thumb.dataset.ready) continue;
      try {
        await draw(c,c.first,thumb,id);
        if (id !== ticket) return;
        thumb.dataset.ready = 'true';
      } catch (error) {
        if (id !== ticket) return;
        thumb.parentElement.title = error.message;
      }
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
  }
  function followAudio(id) {
    if (id !== ticket) return;
    const sample = sound.sample();
    const next = Math.min(data.frames,Math.ceil((sample+1)*data.fps/48000));
    if (next !== frame) return show(next,id);
    if (sample >= sampleAt(data.frames+1,data.fps)) { pause(); return fillStrip(ticket); }
    timer = setTimeout(()=>followAudio(id),Math.max(1,(sampleAt(frame+1,data.fps)-sample)/48));
  }
  function jump(n) {
    pause();
    // A camera edit can interrupt the draw while the source is still loading.
    // Commit the seek and the sample together before waiting for that source.
    seek.value = frame = n;
    picturePending = true;
    if (data.audio) sound.seek(n,data.fps);
    el('time').textContent = 'Preparando q'+n+'…';
    screen.getContext('2d').clearRect(0,0,screen.width,screen.height);
    for (const {button} of slots) button.disabled = true;
    show(n,ticket,true);
  }
  async function start() {
    pause();
    const id = ticket;
    playing = true;
    play.textContent = 'Pausar';
    if (!data.audio) return show(frame === data.frames ? 1 : frame,id);
    try {
      const begin = await sound.prepare(data,()=>ticket === id);
      if (id === ticket) show(Math.ceil((sound.sample()+1)*data.fps/48000),id,false,begin);
    } catch (error) {
      if (id === ticket) { pause(); el('time').textContent = 'Áudio indisponível. '+error.message; }
    }
  }
  seek.oninput = () => jump(seek.valueAsNumber);
  play.onclick = () => {
    if (!playing) return start();
    pause();
    // Pausing invalidates the pending playback draw. Finish the picture on
    // the new ticket without seeking or scheduling sound again.
    return picturePending ? show(frame,ticket,true) : fillStrip(ticket);
  };
  function load(snapshot,at,editable,canListen,transport) {
    if (transport) {
      // Retain the sample within the frame and the already prepared cameras.
      pause();
      strip.replaceChildren();
    } else clear();
    play.disabled = Boolean(snapshot.audio && !canListen);
    if (!snapshot.frames) return;
    data = snapshot;
    writable = editable;
    at = Number.isSafeInteger(at) ? Math.max(1,Math.min(data.frames,at)) : 1;
    el('preview').hidden = false;
    if (!transport) el('time').textContent = 'Preparando…';
    seek.max = data.frames;
    seek.value = frame = at;
    picturePending = true;
    let drag;
    data.clips.forEach((clip,i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.title = clip.scene_id+' · '+(clip.active_camera || 'Principal');
      b.append(document.createElement('canvas'), (i+1)+' · '+(clip.last-clip.first+1)+' q');
      b.onclick = () => jump(clip.start_frame);
      strip.append(b);
      if (!writable) return;
      b.draggable = true;
      b.ondragstart = e => { drag = i; e.dataTransfer.setData('text/plain',String(i)); };
      b.ondragend = () => { drag = undefined; };
      b.ondragover = e => { if (drag != null) e.preventDefault(); };
      b.ondrop = e => { e.preventDefault(); if (drag != null) move(drag,i); };
    });
    if (!transport) jump(at);
    else if (transport.playing && !play.disabled) start();
    else show(at,ticket,true);
  }
  // A refused edit keeps the transport position, including a pending seek.
  function restore(canListen) {
    play.disabled = Boolean(data?.audio && !canListen);
    if (data) show(frame,ticket,true);
  }
  function review(open) {
    if (!data) return false;
    pause();
    if (picturePending || readyFrame !== frame) {
      show(frame,ticket,true);
      return false;
    }
    const layers = frameSources(data,frame).map(layer => {
      const clip = data.clips[layer.index];
      return {scene_id:layer.scene_id,revision:layer.revision,camera:layer.camera ?? null,
        clip:layer.index,timeline_version:data.version,start:clip.start_frame,end:clip.end_frame};
    });
    // Navigation is safe across clips only while this exact edit is still displayed.
    const edit = data;
    const canJump = a => {
      const clip = edit.clips[a.clip];
      return edit === data && a.timeline_version === edit.version && clip &&
        clip.scene_id === a.scene_id && clip.revision === a.revision &&
        (clip.active_camera ?? null) === (a.camera ?? null) &&
        clip.start_frame <= a.frame && a.frame <= clip.end_frame;
    };
    open({project:edit.project,frame,canvas:screen,layers,canJump,jump});
    // pause() invalidated the previous thumbnail pass. Resume missing frames
    // without seeking or restarting the audio transport.
    void fillStrip(ticket);
    return true;
  }
  return {load,clear,pause,restore,review};
}
