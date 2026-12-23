import * as THREE from 'three';
import { BokehPass } from 'three/addons/postprocessing/BokehPass.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { createExposure, shutterTimes } from './optics-prototype.js';
import { createRig, testTrack, FPS, FRAMES, END } from './cinema-rig.js';

const layout = `
  <header><div><small>EXTREME   /   0.21.0</small><h2 id="cinema-title">Curva de 10 metros</h2></div>
    <button type="button" id="cinema-close">Fechar</button></header>
  <div class="cinema-line">
    <button type="button" id="cinema-a" aria-pressed="false">A · Referência</button>
    <button type="button" id="cinema-b" aria-pressed="true">B · Híbrido</button>
    <output id="cinema-samples"></output>
  </div>
  <canvas id="cinema-screen" width="640" height="360" aria-label="Sedã em curva à esquerda"></canvas>
  <div id="cinema-error" role="alert" hidden></div>
  <div class="cinema-line">
    <button id="cinema-play">Reproduzir</button>
    <input id="cinema-frame" type="range" min="1" max="${FRAMES}" value="20" aria-label="Quadro">
    <output id="cinema-time"></output>
  </div>
  <div class="cinema-settings">
    <label>Lente<select id="cinema-lens"><option>24</option><option selected>32</option><option>50</option></select></label>
    <label>Velocidade do carro<select id="cinema-rate"><option value=".75">0,75×</option><option value="1" selected>1×</option><option value="1.5">1,5×</option></select></label>
    <label>Obturador<select id="cinema-angle"><option value="0">0°</option><option value="90">90°</option><option value="180" selected>180°</option><option value="360">360°</option></select></label>
    <label>Foco<select id="cinema-lead"><option value=".15">Adiantar</option><option value="0">Junto ao pan</option><option value="-.2">Atrasar</option><option value="off">Sem desfoque</option></select></label>
  </div>
  <output id="cinema-data"></output>
  <p id="cinema-info"></p>
  <p>Ensaio local de 48 quadros a 24 fps. Lente em mm. Pause para integrar a exposição. Nada é gravado na cena.</p>`;

function rendererFor(screen) {
  const {width,height} = screen;
  const ctx=screen.getContext('2d',{willReadFrequently:true});
  const rig=createRig(), scene=testTrack(rig);
  const renderer=new THREE.WebGLRenderer({antialias:true,preserveDrawingBuffer:true});
  renderer.setSize(width,height,false);
  renderer.shadowMap.enabled=true;
  renderer.toneMapping=THREE.ACESFilmicToneMapping;
  const composer=new EffectComposer(renderer);
  const bokeh=new BokehPass(scene,rig.camera,{aperture:.002,maxblur:.014});
  const output=new OutputPass();
  composer.addPass(new RenderPass(scene,rig.camera));
  composer.addPass(bokeh);
  composer.addPass(output);

  function render(frame, settings, fast) {
    const time=(frame-1)/FPS;
    const samples=shutterTimes(time,FPS,settings.hybrid ? settings.angle : 0,fast ? 1 : 8,0,END);
    const exposure=samples.length>1 ? createExposure(width*height*4) : null;
    for(const t of samples) {
      const {focus}=rig.pose(t,settings);
      if(settings.hybrid && settings.dof) {
        bokeh.uniforms.focus.value=focus;
        composer.render(0);
      } else renderer.render(scene,rig.camera);
      ctx.drawImage(renderer.domElement,0,0);
      exposure?.add(ctx.getImageData(0,0,width,height));
    }
    if(exposure) ctx.putImageData(new ImageData(exposure.resolve(),width,height),0,0);
    return {...rig.pose(time,settings),samples:samples.length};
  }

  function dispose() {
    scene.traverse(obj=>{
      obj.geometry?.dispose();
      obj.shadow?.dispose();
      for(const mat of [obj.material].flat()) mat?.dispose();
    });
    bokeh.dispose();output.dispose();composer.dispose();
    renderer.dispose();renderer.forceContextLoss();
  }
  return {render,dispose};
}

export function openCinemaLab() {
  if (document.getElementById('cinema-dialog')) return;
  const dialog=document.createElement('dialog');
  dialog.id='cinema-dialog';
  dialog.setAttribute('aria-labelledby','cinema-title');
  dialog.innerHTML=layout;
  document.body.append(dialog);
  const el=name=>dialog.querySelector('#cinema-'+name);
  let lab, hybrid=true, playing=false, animation, start;
  const stop=()=>{
    playing=false;
    cancelAnimationFrame(animation);
    el('play').textContent='Reproduzir';
  };
  dialog.onclose=()=>{stop();lab?.dispose();dialog.remove();};
  el('close').onclick=()=>dialog.close();
  dialog.showModal();

  function draw(fast=false) {
    const frame=el('frame').valueAsNumber;
    const options={hybrid,rate:+el('rate').value,lens:+el('lens').value,angle:+el('angle').value,
      lead:Number(el('lead').value)||0,dof:el('lead').value!=='off'};
    el('time').textContent='Q'+frame+' / '+FRAMES;
    el('a').setAttribute('aria-pressed',String(!hybrid));
    el('b').setAttribute('aria-pressed',String(hybrid));
    el('lead').disabled=el('angle').disabled=!hybrid;
    el('info').textContent=hybrid
      ? 'Janela horizontal de 36 mm. O foco passa da placa para o carro. Cada roda percorre seu próprio arco.'
      : 'Controle simplificado com janela de 35 mm. Mesma trajetória, carro tangente à curva, rodas paralelas e foco amplo.';
    try {
      lab ??= rendererFor(el('screen'));
      const {drive,focus,samples}=lab.render(frame,options,fast);
      const {wheels,grip}=drive;
      const fmt=x=>x.toLocaleString('pt-BR',{minimumFractionDigits:1,maximumFractionDigits:1});
      el('data').textContent=[
        fmt(options.rate*8)+' m/s',Math.round(grip.use*100)+'% de aderência exigida',
        hybrid ? 'Esterço '+fmt(wheels[1].steer)+'° / '+fmt(wheels[3].steer)+'°' : 'Esterço 0°',
        hybrid && options.dof ? 'Foco '+fmt(focus)+' m' : 'Foco amplo'
      ].join('   ·   ');
      el('samples').textContent=samples===1?'1 amostra':samples+' subquadros';
      el('error').hidden=true;
      el('screen').hidden=el('play').disabled=false;
    } catch(err) {
      stop();
      el('error').textContent=err.message;
      el('error').hidden=false;
      el('screen').hidden=el('play').disabled=true;
      el('data').textContent=el('samples').textContent='';
    }
  }
  function tick(now) {
    if (!playing || !dialog.open) return;
    const next=Math.min(FRAMES,1+Math.floor((now-start)*FPS/1000));
    if (next===FRAMES) {stop();el('frame').value=next;draw();return;}
    if (next!==el('frame').valueAsNumber) {el('frame').value=next;draw(true);}
    if (playing) animation=requestAnimationFrame(tick);
  }
  el('play').onclick=()=>{
    if (playing) {stop();draw();return;}
    if (el('frame').valueAsNumber===FRAMES) el('frame').value=1;
    playing=true;
    el('play').textContent='Pausar';
    draw(true);
    start=performance.now()-(el('frame').valueAsNumber-1)*1000/FPS;
    if (playing) animation=requestAnimationFrame(tick);
  };
  el('frame').oninput=()=>{stop();draw(true);};
  el('frame').onchange=()=>draw();
  for (const id of ['lens','rate','angle','lead']) el(id).onchange=()=>{stop();draw();};
  for (const id of ['a','b']) el(id).onclick=()=>{stop();hybrid=id==='b';draw();};
  draw();
}
