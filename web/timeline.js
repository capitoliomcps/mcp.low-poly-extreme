import { validAudio, sameAudio, sampleAt } from './timeline-audio.js';
import { attachPreview } from './timeline-preview.js';

function fields({scene_id,revision,first,last,camera_id=null,primary=false,transition='cut',transition_frames=0}) {
  return {scene_id,revision,first,last,camera_id,primary,transition,transition_frames};
}

function sameList(a,b) {
  return a.length === b.length && a.every((clip,i) => {
    const right = fields(b[i]);
    return Object.entries(fields(clip)).every(([key,value]) => value === right[key]);
  });
}

// Responses cross the host bridge. Check the project and the complete displayed
// range before any of the returned identifiers can reach a source request.
function validTimeline(data,project,minVersion) {
  if (!validAudio(data?.audio) || data?.project !== project || !Number.isSafeInteger(data.version) || data.version < minVersion ||
      !Array.isArray(data.clips) || data.clips.length > 100) return false;
  if (!data.clips.length) return data.frames === 0 && data.fps === null;
  if (!Number.isInteger(data.fps) || data.fps < 1 || data.fps > 60) return false;
  const slug = id => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(id);
  let end = 0, available = 0;
  for (const c of data.clips) {
    if (!slug(c?.scene_id) || typeof c.revision !== 'string' || !/^[0-9a-f]{12}$/.test(c.revision) ||
        !Array.isArray(c.cameras) || !c.cameras.every(slug) || typeof c.primary !== 'boolean' ||
        (c.active_camera !== null && !c.cameras.includes(c.active_camera)) ||
        (c.camera_id !== null && c.camera_id !== c.active_camera) ||
        (c.primary && c.active_camera !== null)) return false;
    const overlap = c.transition_frames;
    const length = c.last - c.first + 1;
    if (![c.first,c.last,c.source_frames,overlap].every(Number.isSafeInteger) ||
        c.first < 1 || c.last > c.source_frames || overlap < 0 || overlap >= length || overlap > available ||
        !(overlap ? ['dissolve','black','white'] : ['cut']).includes(c.transition) ||
        c.start_frame !== end + 1 - overlap || c.end_frame !== end + length - overlap) return false;
    end = c.end_frame;
    available = length - overlap - 1;
  }
  return end === data.frames && end <= 1800 && (!data.audio || sampleAt(end+1,data.fps) <= data.audio.samples);
}

async function readTimeline(call,project,base) {
  const data = await call('get_low_poly_timeline',{project});
  if (!validTimeline(data,project,base?.version ?? 0) ||
      (data.version === base?.version && (!sameList(data.clips,base.clips) || !sameAudio(data.audio,base.audio))))
    throw Error('Leitura da montagem inválida. Recarregue antes de editar.');
  return data;
}

function canReplace(caps) {
  // Older servers offered only replacement. An append-only registry is never sufficient.
  return caps?.timeline === true && (caps.timeline_replace ?? !caps.timeline_append) === true;
}

// Never replay a write on an ambiguous response. Only the caller can approve
// another edit against a newly read version. No scene operation belongs here.
export async function saveSelection(call, base, clips, current = () => true, project = base.project, caps) {
  if ((caps && !canReplace(caps)) || base.history || base.history_id) throw Error('Histórico de montagem somente para leitura neste painel.');
  if (!Array.isArray(clips)) throw Error('Informe todos os trechos.');
  if (base.project !== project) throw Error('O projeto da montagem mudou. Reabra a montagem.');
  const changed = data => data.version !== base.version || !sameList(data.clips,base.clips);
  const conflict = data => ({data,notice:'Outra edição alterou a montagem. Confira a lista atual e refaça apenas os cortes.'});
  const latest = await readTimeline(call,project,base);
  if (latest.history || latest.history_id) return {data:latest,notice:'Histórico somente para leitura.'};
  if (sameAudio(latest.audio,base.audio) && sameList(latest.clips,clips)) return {data:latest};
  if (changed(latest)) return conflict(latest);
  if (!current()) throw Error('Edição encerrada.');
  let failure;
  try {
    const saved = await call('save_low_poly_timeline',{project,expected_version:base.version,clips});
    if (validTimeline(saved,project,base.version) && saved.version === base.version+1 &&
        sameAudio(saved.audio,base.audio) && sameList(saved.clips,clips)) return {data:saved};
  } catch (error) { failure = error; }
  const data = await readTimeline(call,project,base);
  if (sameAudio(data.audio,base.audio) && sameList(data.clips,clips)) return {data,notice:'Lista confirmada após releitura.'};
  if (changed(data)) return conflict(data);
  return {data,notice:failure?.message || 'Não foi possível confirmar a edição. Confira a montagem.'};
}

// Each edit is committed against the last version read in this dialog.
export function attachTimeline(panel, context, call, unpack, openReview) {
  const el = key => panel['timeline-'+key];
  const dialog = el('dialog');
  let source, snapshot, writable = false, generation = 0;
  const canEdit = () => dialog.open && writable && !el('editor').disabled;
  const preview = attachPreview(el, call, unpack, (from,to) => {
    if (!canEdit() || from === to) return;
    const clips = snapshot.clips.map(fields);
    clips.splice(to,0,...clips.splice(from,1));
    request(clips);
  }, (i,frame,camera) => {
    if (!canEdit()) return;
    const clips = snapshot.clips.map(fields);
    const original = clips[i];
    const first = original.first + frame - snapshot.clips[i].start_frame;
    const cut = {...original,first,camera_id:camera,primary:camera === null};
    if (first === original.first) clips[i] = cut;
    else {
      cut.transition = 'cut';
      cut.transition_frames = 0;
      original.last = first - 1;
      clips.splice(i+1,0,cut);
    }
    request(clips,frame,true);
  });
  if (openReview && el('review')) el('review').onclick = () => {
    if (!el('editor').disabled && !preview.review(openReview))
      el('status').textContent = 'Aguarde a imagem do quadro e clique em Anotar quadro novamente.';
  };
  dialog.onclose = () => { generation++; preview.clear(); };
  async function request(clips,frame=1,cameraOnly=false) {
    if (clips && !canEdit()) return;
    const project = source.project;
    // Moving or removing the first shot leaves its successor without an incoming cut.
    if (clips?.length) Object.assign(clips[0],{transition:'cut',transition_frames:0});
    const transport = preview.pause();
    const ticket = ++generation;
    el('editor').disabled = true;
    el('status').textContent = clips ? 'Salvando montagem…' : 'Carregando montagem…';
    try {
      const current = () => generation === ticket && dialog.open;
      const caps = (await call('get_low_poly_capabilities',{}))?.cinema;
      if (!current()) return;
      if (caps?.read_timeline !== true || (clips && !canReplace(caps)))
        throw Error('Montagem indisponível nesta conexão. Descreva a proposta no chat do projeto.');
      const {data,notice} = clips
        ? await saveSelection(call,snapshot,clips,current,project,caps)
        : {data:await readTimeline(call,project,snapshot)};
      if (!current()) return;
      const unchanged = clips && notice && data.version === snapshot.version;
      // A confirmed camera-only edit leaves the output clock untouched. A
      // conflict may supply an unrelated cut, even with the same audio ID.
      const keep = cameraOnly && data.version <= snapshot.version+1 &&
        data.frames === snapshot.frames && data.fps === snapshot.fps &&
        sameAudio(data.audio,snapshot.audio) && sameList(data.clips,clips);
      snapshot = data;
      writable = canReplace(caps) && !data.history && !data.history_id;
      render();
      for (const key of ['first','last','add']) el(key).disabled = !writable;
      if (!writable)
        el('list').querySelectorAll('button,select,input').forEach(control => control.disabled = true);
      if (unchanged) preview.restore(caps.timeline_audio?.preview === true);
      else preview.load(data,cameraOnly ? transport.frame : frame,writable,
        caps.timeline_audio?.preview === true,keep ? transport : null);
      el('editor').disabled = false;
      const summary = data.frames
        ? data.frames+' quadros · '+(data.frames/data.fps).toFixed(2)+' s · versão '+data.version
        : 'Montagem vazia.';
      const coverage = data.coverage_pending?.length ? 'Confira a visibilidade dos gestos na montagem.' : '';
      const audio = !data.audio ? '' : caps.timeline_audio?.preview === true
        ? 'Áudio estéreo · 48 kHz.' : 'Áudio vinculado. Reprodução indisponível nesta conexão.';
      el('status').textContent = [notice,summary,audio,coverage,writable ? '' : 'Somente leitura.'].filter(Boolean).join(' ');
    } catch (error) {
      if (ticket === generation) {
        writable = false;
        preview.clear();
        el('list').replaceChildren();
        el('status').textContent = error.message;
        el('editor').disabled = true;
      }
    }
  }
  function render() {
    el('list').replaceChildren();
    snapshot.clips.forEach((clip,i) => {
      const row = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = 'q'+clip.start_frame+'–'+clip.end_frame+' · '+clip.scene_id;
      const detail = document.createElement('div');
      detail.textContent = 'Origem q'+clip.first+'–'+clip.last+' · '+clip.revision+
        (clip.source_changed ? ' · origem revisada' : '');
      const angle = document.createElement('select');
      angle.setAttribute('aria-label','Câmera do trecho '+(i+1));
      angle.add(new Option('Principal',''));
      clip.cameras.forEach(id => angle.add(new Option(id,id)));
      angle.value = clip.active_camera ?? '';
      angle.onchange = () => {
        const clips = snapshot.clips.map(fields);
        clips[i].primary = !angle.value;
        clips[i].camera_id = angle.value || null;
        angle.value = clip.active_camera ?? '';
        request(clips,undefined,true);
      };
      const trim = key => {
        const input = document.createElement('input');
        input.type = 'number';
        input.min = 1;
        input.max = clip.source_frames;
        input.value = clip[key];
        input.setAttribute('aria-label',(key === 'first' ? 'Entrada' : 'Saída')+' do trecho '+(i+1));
        return input;
      };
      const first = trim('first'), last = trim('last');
      const effect = document.createElement('select');
      effect.setAttribute('aria-label','Transição do trecho '+(i+1));
      for (const [id,label] of Object.entries({cut:'Corte seco',dissolve:'Fusão',black:'Via preto',white:'Via branco'}))
        effect.add(new Option(label,id));
      effect.value = clip.transition;
      const duration = document.createElement('input');
      duration.type = 'number';
      duration.min = 0;
      duration.value = clip.transition_frames;
      duration.setAttribute('aria-label','Duração da transição em quadros do trecho '+(i+1));
      duration.disabled = effect.value === 'cut';
      effect.onchange = () => {
        duration.disabled = effect.value === 'cut';
        duration.value = duration.disabled ? 0 : Math.max(1,duration.valueAsNumber || 0);
      };
      const apply = document.createElement('button');
      apply.className = 'secondary-button';
      apply.textContent = 'Ajustar';
      apply.onclick = () => {
        if (!canEdit()) return;
        if (!Number.isSafeInteger(duration.valueAsNumber)) {
          el('status').textContent = 'Informe a duração da transição em quadros inteiros.';
          return;
        }
        const clips = snapshot.clips.map(fields);
        clips[i].first = first.valueAsNumber;
        clips[i].last = last.valueAsNumber;
        clips[i].transition = effect.value;
        clips[i].transition_frames = duration.valueAsNumber;
        const start = i ? snapshot.clips[i-1].end_frame + 1 - duration.valueAsNumber : 1;
        request(clips,start);
      };
      if (i) row.append(effect,duration,' quadros',document.createElement('br'));
      row.append(title,detail,first,' – ',last,apply,document.createElement('br'),angle);
      for (const [label,step] of [['Subir',-1],['Descer',1],['Retirar',0]]) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'secondary-button';
        btn.textContent = label;
        btn.disabled = i+step<0 || i+step>=snapshot.clips.length;
        btn.onclick = () => {
          const clips = snapshot.clips.map(fields);
          if (!step) clips.splice(i,1);
          else [clips[i],clips[i+step]] = [clips[i+step],clips[i]];
          request(clips);
        };
        row.append(btn);
      }
      el('list').append(row);
    });
  }
  el('open').onclick = () => {
    const opening = context();
    if (!opening || dialog.open) return;
    source = {...opening};
    writable = false;
    snapshot = null;
    el('list').replaceChildren();
    el('source').textContent = source.scene_id+' · '+source.revision;
    el('first').max = el('last').max = source.frames;
    el('first').value = source.first;
    el('last').value = source.frames;
    dialog.showModal();
    request();
  };
  el('close').onclick = () => dialog.close();
  el('refresh').onclick = () => request();
  el('add').onclick = () => {
    if (!canEdit()) return;
    const {scene_id,revision} = source;
    const current = context();
    if (!current || current.project !== source.project || current.scene_id !== scene_id || current.revision !== revision) {
      el('status').textContent = 'A cena mudou. Reabra a montagem.';
      return;
    }
    request([...snapshot.clips.map(fields),{scene_id,revision,first:el('first').valueAsNumber,last:el('last').valueAsNumber}]);
  };
}
