import { composite } from './transition.js';
import { createScene } from './scene.js';
import { preloadRiders } from './rider.js';
import { editorialFrameAt } from './transport-clock.js';

// The program and up to four angle monitors share the same saved scene data.
export function attachPreview(el, call, unpack, move, cut) {
  let data, surface, view, angle, ticket = 0, frame = 1, playing = false, timer;
  const outgoing = document.createElement('canvas'), incoming = document.createElement('canvas');
  const cache = new Map();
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
      button.disabled = camera === (clip.active_camera ?? null);
      button.onclick = () => cut(i,n,camera,playing);
    }
  }
  function changePage(next) {
    page = next;
    if (!multi.open) releaseAngles();
    if (data && !playing) jump(frame);
  }
  multi.ontoggle = () => changePage(0);
  more.onclick = () => changePage(page+1);
  function pause() {
    ticket++;
    clearTimeout(timer);
    playing = false;
    play.textContent = 'Reproduzir';
  }
  function clear() {
    pause();
    releaseAngles();
    cache.clear();
    view?.dispose();
    view?.renderer.forceContextLoss();
    surface = view = angle = data = null;
    strip.replaceChildren();
    screen.width = 1;
    el('preview').hidden = true;
  }
  async function draw(clip, local, target, id) {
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
    const next = key+'/'+(active_camera ?? '');
    if (angle !== next) {
      view?.dispose();
      angle = null;
      const scale = Math.min(1,480/Math.max(spec.width,spec.height));
      view = createScene(surface,{...spec,active_camera,width:Math.round(spec.width*scale),height:Math.round(spec.height*scale)});
      angle = next;
    }
    view.draw(editorialFrameAt(local,spec.animation.editorial_reverse));
    if (target.width !== surface.width || target.height !== surface.height) {
      target.width = surface.width;
      target.height = surface.height;
    }
    target.getContext('2d').drawImage(surface,0,0);
    return spec;
  }
  async function show(n, id, thumbnails = false) {
    try {
      const start = performance.now();
      const i = data.clips.findLastIndex(c => n >= c.start_frame);
      const clip = data.clips[i];
      const local = clip.first+n-clip.start_frame;
      const step = n-clip.start_frame;
      const blending = step < clip.transition_frames;
      if (blending) {
        const prev = data.clips[i-1];
        await draw(prev,prev.last+n-prev.end_frame,outgoing,id);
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
      el('time').textContent = 'q'+frame+' / '+data.frames+' · trecho '+(i+1);
      [...strip.children].forEach((b,j) => b.setAttribute('aria-current',String(i===j)));
      if (playing) {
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
  function jump(n) { pause(); show(n,ticket,true); }
  seek.oninput = () => jump(seek.valueAsNumber);
  play.onclick = () => {
    if (playing) { pause(); return fillStrip(ticket); }
    pause();
    playing = true;
    play.textContent = 'Pausar';
    show(frame === data.frames ? 1 : frame,ticket);
  };
  function load(snapshot,at,resume) {
    clear();
    if (!snapshot.frames) return;
    surface = document.createElement('canvas');
    data = snapshot;
    el('preview').hidden = false;
    el('time').textContent = 'Preparando…';
    seek.max = data.frames;
    seek.value = frame = 1;
    let drag;
    data.clips.forEach((clip,i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.title = clip.scene_id+' · '+(clip.active_camera || 'Principal');
      b.append(document.createElement('canvas'), (i+1)+' · '+(clip.last-clip.first+1)+' q');
      b.onclick = () => jump(clip.start_frame);
      b.draggable = true;
      b.ondragstart = e => { drag = i; e.dataTransfer.setData('text/plain',String(i)); };
      b.ondragend = () => { drag = undefined; };
      b.ondragover = e => { if (drag != null) e.preventDefault(); };
      b.ondrop = e => { e.preventDefault(); if (drag != null) move(drag,i); };
      strip.append(b);
    });
    if (resume) {
      playing = true;
      play.textContent = 'Pausar';
      show(at,ticket);
    } else jump(at);
  }
  return {load,clear,pause};
}
