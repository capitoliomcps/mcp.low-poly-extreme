// Manual notes are deliberately independent of direction context and model messages.
const states = { open: 'Aberta', working: 'Em revisão', resolved: 'Resolvida' };
const token = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2,'0')).join('');
const clamp = x => Math.min(1,Math.max(0,x));
const range = a => a.first === a.last ? 'Q'+a.frame : 'Q'+a.first+'–'+a.last+' · marca Q'+a.frame;

export function markBetween(a,b) {
  const x = Math.min(a.x,b.x), y = Math.min(a.y,b.y);
  if (Math.abs(a.x-b.x)<.005 || Math.abs(a.y-b.y)<.005) return a;
  return {x,y,x2:Math.max(a.x,b.x),y2:Math.max(a.y,b.y)};
}

function paint(canvas, source, point) {
  canvas.width=source.width;
  canvas.height=source.height;
  const ctx=canvas.getContext('2d');
  ctx.drawImage(source,0,0);
  if (!point) return;
  const {width:w,height:h}=canvas, x=w*point.x, y=h*point.y;
  const scale=Math.max(w,h)/520;
  ctx.beginPath();
  if (point.x2!=null) {
    ctx.rect(x,y,w*point.x2-x,h*point.y2-y);
    ctx.fillStyle='#ffad722a'; ctx.fill();
  } else {
    ctx.arc(x,y,8*scale,0,Math.PI*2);
    ctx.fillStyle='#ffad72'; ctx.fill();
  }
  ctx.strokeStyle='#24170b';ctx.lineWidth=5*scale;ctx.stroke();
  ctx.strokeStyle='#ffbd88';ctx.lineWidth=2.5*scale;ctx.stroke();
}

function thumbnail(source) {
  const c=document.createElement('canvas');
  const ratio=Math.min(1,352/Math.max(source.width,source.height));
  c.width=Math.max(1,Math.round(source.width*ratio));
  c.height=Math.max(1,Math.round(source.height*ratio));
  c.getContext('2d').drawImage(source,0,0,c.width,c.height);
  return c.toDataURL('image/jpeg',.74).split(',')[1];
}

export function attachReview(panel, call, onClose) {
  const $=id=>panel['review-'+id];
  const dialog=$('dialog'), canvas=$('picture'), source=document.createElement('canvas');
  let basis, point, drag, version, selection, pending, busy=false, serial=0, offset=0;
  let corners;
  const editing = () => selection && (selection.assignee!==$('edit-owner').value || selection.status!==$('status').value);
  function guardEdit() {
    const changed=Boolean(editing());
    for (const id of ['filter','refresh','prev','next','items','save']) {
      if (id==='items') $(id).inert=changed;
      else if (id==='save') $(id).disabled=changed || version==null;
      else if (id==='prev') $(id).disabled=changed || !offset;
      else if (id==='next') $(id).disabled=changed || offset+$('items').childElementCount>=Number($('total').textContent);
      else $(id).disabled=changed;
    }
    $('undo').hidden=!changed;
    $('change').disabled=!changed;
  }
  $('undo').onclick=()=>{
    $('edit-owner').value=selection.assignee;
    $('status').value=selection.status;
    guardEdit();
  };
  $('status').onchange=$('edit-owner').oninput=guardEdit;
  const say=(text,error=false)=>{ $('notice').textContent=text; $('notice').dataset.error=String(error); };
  function lock(value) {
    busy=value;
    $('actions').disabled=value;
    $('close').disabled=value;
    guardEdit();
  }
  function showPoint(p, fromKeyboard=false) {
    if (!fromKeyboard) corners=null;
    point=p;
    paint(canvas,source,p);
    $('mark').textContent=!p?'Quadro inteiro':(p.x2!=null?'Área':'Ponto')+' · '+Math.round(100*p.x)+'% × '+Math.round(100*p.y)+'%';
    $('clear').disabled=!p;
  }
  function coords(e) {
    const r=canvas.getBoundingClientRect();
    return {x:clamp((e.clientX-r.left)/r.width),y:clamp((e.clientY-r.top)/r.height)};
  }
  canvas.onpointerdown=e=>{
    if (e.button!==0 || drag || busy) return;
    canvas.setPointerCapture(e.pointerId);
    drag={start:coords(e),id:e.pointerId,old:point};
    showPoint(drag.start);
  };
  canvas.onpointermove=e=>{ if (drag?.id===e.pointerId) showPoint(markBetween(drag.start,coords(e))); };
  canvas.onpointerup=e=>{ if (drag?.id===e.pointerId) {showPoint(markBetween(drag.start,coords(e)));drag=null;} };
  canvas.onpointercancel=()=>{if (drag) showPoint(drag.old);drag=null;};
  canvas.onkeydown=e=>{
    const shift={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[e.key];
    if (!shift || busy) return;
    e.preventDefault();
    const p=point??{x:.5,y:.5};
    const move=q=>({x:clamp(q.x+shift[0]*.01),y:clamp(q.y+shift[1]*.01)});
    if (!e.shiftKey) return showPoint(move(p));
    // Keep a zero-width first step until the other axis is moved.
    corners??={start:{x:p.x,y:p.y},end:{x:p.x2??p.x,y:p.y2??p.y}};
    corners.end=move(corners.end);
    showPoint(markBetween(corners.start,corners.end),true);
  };
  $('clear').onclick=()=>showPoint(null);
  function layer() {
    const current=basis.layers[Number($('layer').value)];
    for(const id of ['first','last']) {
      $(id).min=current.start;
      $(id).max=current.end;
      $(id).value=basis.frame;
    }
    $('first').max=$('last').min=basis.frame;
  }
  $('layer').onchange=layer;
  const query=(options={})=>call('list_low_poly_review_notes',{project:basis.project,...options});
  function list(result) {
    version=result.version;
    $('items').replaceChildren();
    $('total').textContent=String(result.total);
    $('prev').disabled=!offset;
    $('next').disabled=offset+result.items.length>=result.total;
    $('pages').hidden=result.total<=20;
    $('page').textContent=(offset+1)+'–'+(offset+result.items.length);
    if (!result.items.length) $('items').textContent='Nenhuma nota nesta seleção.';
    for (const row of result.items) {
      const a=row.anchor;
      const btn=document.createElement('button');
      btn.type='button';
      const title=document.createElement('b'), body=document.createElement('span'), tag=document.createElement('small');
      title.textContent=(a.clip==null?a.scene_id:'Montagem · trecho '+(a.clip+1))+' · '+range(a);
      tag.textContent=states[row.status]+(row.assignee?' · '+row.assignee:'');
      body.textContent=row.text;
      btn.append(title,body,tag);
      btn.dataset.note=row.id;
      btn.onclick=()=>inspect(row.id);
      $('items').append(btn);
    }
  }
  async function load(message='') {
    const ticket=++serial;
    lock(true);
    $('detail').hidden=true; selection=null;
    try {
      const status=$('filter').value||undefined;
      let result=await query({status,offset});
      if (ticket!==serial) return;
      if (!result.items.length && offset) {offset=0;result=await query({status,offset});}
      if (ticket!==serial) return;
      list(result);say(message);
    } catch (err) {
      if(ticket===serial){version=null;say('Falha ao ler a fila. '+err.message,true);}
    } finally { if (ticket===serial) lock(false); }
  }
  async function inspect(id) {
    const ticket=++serial;
    lock(true);
    try {
      const result=await query({note_id:id});
      if(ticket!==serial) return;
      if(result.version!==version) return load('A fila mudou. Selecione a nota de novo.');
      const row=result.items[0], a=row.anchor;
      selection=row;
      $('detail').hidden=false;
      for (const btn of $('items').children) btn.setAttribute('aria-current',String(btn.dataset.note===id));
      $('description').textContent=row.text;
      $('locked').textContent=row.preserve?'Preservar · '+row.preserve:'';
      $('origin').textContent=[a.scene_id,a.revision,a.camera||'Principal',range(a),a.clip==null?'Cena':'Montagem v'+a.timeline_version+' · trecho '+(a.clip+1)+' · fonte Q'+row.origin.source_frame].join(' / ');
      $('edit-owner').value=row.assignee;
      $('status').value=row.status;
      $('history').textContent=row.history.map(e=>new Date(e.at).toLocaleString('pt-BR')+' · '+states[e.status]+' · '+(e.assignee||'Sem responsável')+' · '+e.author.slice(0,6)).join('\n');
      const match=basis.canJump ? basis.canJump(a) : basis.layers.some(l=>l.scene_id===a.scene_id && l.revision===a.revision &&
        (l.camera??null)===(a.camera??null) && (l.timeline_version??null)===(a.timeline_version??null) && (l.clip??null)===(a.clip??null));
      $('jump').disabled=!match;
      $('jump').textContent=match?'Ir para Q'+a.frame:'Abra a origem para navegar';
      $('proof').hidden=true;
      if (row.thumbnail) {
        const img=new Image();
        img.src='data:image/jpeg;base64,'+row.thumbnail;
        await img.decode();
        if(ticket!==serial)return;
        paint($('proof'),img,a.region);$('proof').hidden=false;
      }
      say(row.thumbnail?'':'A miniatura está indisponível. O texto foi preservado.',!row.thumbnail);
      $('detail').scrollIntoView({block:'nearest'});
    } catch(err) { if(ticket===serial)say(err.message,true); }
    finally { if(ticket===serial) lock(false); }
  }
  async function save(action) {
    if(busy || version==null) return;
    const ticket=++serial;
    const body=JSON.stringify(action);
    // A lost response can be retried with the same ID, including after a list refresh.
    if(pending?.body!==body) pending={body,id:token()};
    lock(true);
    say('Gravando…');
    try {
      const result=await call('save_low_poly_review_note',{project:basis.project,expected_version:version,operation_id:pending.id,action});
      if(ticket!==serial)return;
      if(!result?.note_id) throw Error('Resposta sem confirmação. Atualize antes de repetir.');
      pending=null;
      $('discard').hidden=true;
      if(action.anchor) {
        $('text').value=$('preserve').value=$('owner').value='';
        $('filter').value=''; showPoint(null);layer();
      }
      offset=0;
      await load(action.anchor?'Nota salva na fila manual.':'Alteração registrada.');
    } catch(err) {
      if (ticket!==serial) return;
      const recovery=editing()
        ? ' Para recarregar, use “Desfazer edição da nota” e depois “Atualizar”.'
        : ' Confira a fila antes de repetir.';
      say(err.message+recovery,true);
      lock(false);
    }
  }
  $('form').onsubmit=e=>{
    e.preventDefault();
    if(editing()) return say('Grave ou desfaça a alteração na fila.',true);
    if(!$('text').value.trim()) return say('Escreva a correção desejada.',true);
    const {start,end,...origin}=basis.layers[Number($('layer').value)];
    const anchor={...origin,first:$('first').valueAsNumber,last:$('last').valueAsNumber,frame:basis.frame,region:point};
    save({anchor,text:$('text').value.trim(),preserve:$('preserve').value.trim(),assignee:$('owner').value.trim(),thumbnail:thumbnail(source)});
  };
  $('change').onclick=()=>save({note_id:selection.id,status:$('status').value,assignee:$('edit-owner').value.trim()});
  $('filter').onchange=()=>{offset=0;load();};
  $('refresh').onclick=()=>load();
  $('prev').onclick=()=>{offset=Math.max(0,offset-20);load();};
  $('next').onclick=()=>{offset+=20;load();};
  const dirty=()=>Boolean(point || ['text','preserve','owner'].some(id=>$(id).value.trim()) ||
    editing());
  function close(jump) {
    if(busy)return;
    if(dirty()) { $('discard').hidden=false; say('Há alterações sem salvar.');return; }
    const go=basis.jump;
    dialog.close();
    if(jump) go(jump);
  }
  $('jump').onclick=()=>{
    if (basis.canJump && !basis.canJump(selection.anchor)) return say('Reabra a montagem da nota.',true);
    close(selection.anchor.frame);
  };
  $('close').onclick=()=>close();
  // Chromium can make consecutive native cancel events non-cancelable. While
  // saving, the disabled fieldset can move keyboard focus outside the dialog.
  function escape(e) {
    if (!dialog.open || e.key!=='Escape') return;
    e.preventDefault();
    close();
  }
  dialog.oncancel=e=>{e.preventDefault();close();};
  $('discard').onclick=()=>{if(!busy)dialog.close();};
  // A native close event can arrive after the dialog has already reopened.
  dialog.onclose=()=>{
    if(dialog.open) return;
    document.removeEventListener('keydown',escape,true);
    ++serial;
    basis=selection=drag=pending=null;
    onClose();
  };
  function open(context) {
    if(!context || !context.layers.length || dialog.open) return;
    basis=context;offset=0;version=selection=drag=pending=null;
    $('discard').hidden=true;
    dialog.scrollTop=0;
    $('form').reset();$('filter').value='';
    $('layer').replaceChildren(...context.layers.map((l,i)=>new Option(
      (l.clip==null?'Cena':'Trecho '+(l.clip+1))+' · '+l.scene_id+' · '+(l.camera||'Principal')+' · '+l.revision,i)));
    $('layer').value='0';layer();
    $('caption').textContent=context.project+' / '+(context.layers[0].clip==null?'Cena':'Montagem')+' / Q'+context.frame;
    source.width=context.canvas.width;source.height=context.canvas.height;
    source.getContext('2d').drawImage(context.canvas,0,0);
    showPoint(null);$('items').replaceChildren();$('total').textContent='';
    dialog.showModal();
    document.addEventListener('keydown',escape,true);
    load('Fila local. Nenhuma consulta a modelos.');
  }
  return {open,get active(){return dialog.open;}};
}
