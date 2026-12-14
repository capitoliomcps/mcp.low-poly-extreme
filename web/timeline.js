import { attachPreview } from './timeline-preview.js';

// Each edit is committed against the last version read in this dialog.
export function attachTimeline(panel, context, call, unpack) {
  const el = key => panel['timeline-'+key];
  const dialog = el('dialog');
  let source, snapshot, generation = 0;
  const preview = attachPreview(el, call, unpack, (from,to) => {
    if (!snapshot || el('editor').disabled || from === to) return;
    const clips = snapshot.clips.map(fields);
    clips.splice(to,0,...clips.splice(from,1));
    request(clips);
  }, (i,frame,camera,playing) => {
    if (!snapshot || el('editor').disabled) return;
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
    request(clips,frame,playing);
  });
  dialog.onclose = () => { generation++; preview.clear(); };
  const fields = ({scene_id,revision,first,last,camera_id,primary,transition,transition_frames}) =>
    ({scene_id,revision,first,last,camera_id,primary,transition,transition_frames});

  async function request(clips,frame=1,resume=false) {
    // Moving or removing the first shot leaves its successor without an incoming cut.
    if (clips?.length) Object.assign(clips[0],{transition:'cut',transition_frames:0});
    preview.pause();
    const ticket = ++generation;
    el('editor').disabled = true;
    el('status').textContent = clips ? 'Salvando montagem…' : 'Carregando montagem…';
    try {
      const data = clips
        ? await call('save_low_poly_timeline',{project:source.project,expected_version:snapshot.version,clips})
        : await call('get_low_poly_timeline',{project:source.project});
      if (generation !== ticket || !dialog.open) return;
      snapshot = data;
      render();
      preview.load(data,frame,resume);
      el('editor').disabled = false;
      el('status').textContent = data.frames
        ? data.frames+' quadros · '+(data.frames/data.fps).toFixed(2)+' s · versão '+data.version
        : 'Adicione o primeiro trecho da cena aberta.';
    } catch (error) {
      if (ticket === generation) {
        el('status').textContent = error.message;
        el('editor').disabled = !snapshot;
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
        request(clips);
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
    source = context();
    if (!source) return;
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
    const {scene_id,revision} = source;
    const current = context();
    if (!current || current.project !== source.project || current.scene_id !== scene_id || current.revision !== revision) {
      el('status').textContent = 'A cena mudou. Reabra a montagem.';
      return;
    }
    request([...snapshot.clips.map(fields),{scene_id,revision,first:el('first').valueAsNumber,last:el('last').valueAsNumber}]);
  };
}
