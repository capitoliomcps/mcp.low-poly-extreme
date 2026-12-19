// The timeline owns one unwarped sample clock. Source scene clocks never reach it.
export const sampleAt = (frame,fps) => Math.floor((frame-1)*48000/fps);

export function validAudio(a) {
  return a === undefined || (typeof a?.id === 'string' && /^[a-f0-9]{64}$/.test(a.id) &&
    a.id === a.sha256 && a.sample_rate === 48000 && a.channels === 2 && a.origin_sample === 0 &&
    Number.isSafeInteger(a.samples) && a.samples > 0 && a.samples <= 4194304);
}

export function sameAudio(a,b) {
  return validAudio(a) && validAudio(b) && a?.id === b?.id && a?.samples === b?.samples;
}

async function decode(call,context,edit) {
  const result = await call('get_low_poly_timeline_audio',{project:edit.project,expected_version:edit.version});
  if (result?.project !== edit.project || result.version !== edit.version || !sameAudio(edit.audio,result.audio) ||
      typeof result.data_base64 !== 'string' || result.data_base64.length > 22369624)
    throw Error('Áudio de outra montagem. Recarregue a lista.');
  const binary = atob(result.data_base64);
  const bytes = new Uint8Array(binary.length);
  for (let i=0;i<bytes.length;i++) bytes[i] = binary.charCodeAt(i);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  if (Array.from(hash,b=>b.toString(16).padStart(2,'0')).join('') !== edit.audio.sha256)
    throw Error('Hash de áudio divergente.');
  const buffer = await context.decodeAudioData(bytes.buffer);
  if (buffer.sampleRate !== 48000 || buffer.numberOfChannels !== 2 || buffer.length !== edit.audio.samples)
    throw Error('Formato de áudio divergente.');
  return buffer;
}

export function soundtrack(call) {
  let context, source, offset = 0, start, end, generation = 0;
  // currentTime can refer to a block already rendering. Give both edges
  // three 128-sample quanta, on the same integer sample clock.
  const scheduled = time => (Math.round(time*48000)+384)/48000;
  const sampleAtTime = time => Math.min(end,offset+Math.max(0,Math.round((time-start)*48000)));
  const sample = () => source ? sampleAtTime(context.currentTime) : offset;
  function stop() {
    generation++;
    if (!source) return;
    const node = source;
    const now = context.currentTime;
    const finish = start+(end-offset)/48000;
    const when = now < start ? now : Math.min(scheduled(now),finish);
    node.stop(when);
    offset = sampleAtTime(when);
    // Leave a scheduled tail to Web Audio. Disconnecting inside 'ended'
    // can still interrupt the downstream graph's final render quantum.
    if (when <= now) node.disconnect();
    source = null;
  }
  function clear() {
    stop();
    if (context) context.close();
    context = null;
    offset = 0;
  }
  async function prepare(edit,isCurrent) {
    // A stop also cancels decoding and any prepared but unissued start.
    const id = ++generation;
    const current = () => id === generation && isCurrent();
    // Resume inside the click. Check the saved version and bytes again on each restart.
    const ctx = context ??= new AudioContext({sampleRate:48000});
    await ctx.resume();
    if (!current()) return;
    const buffer = await decode(call,ctx,edit);
    if (!current()) return;
    end = sampleAt(edit.frames+1,edit.fps);
    if (offset >= end) offset = 0;
    return async () => {
      if (!current() || source) return;
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(ctx.destination);
      source = node;
      start = scheduled(ctx.currentTime);
      node.start(start,offset/48000,(end-offset)/48000);
      // The prepared picture is in place. Release its clock at the scheduled
      // sample, even if the context advances more slowly than wall time.
      while (source === node && current() && ctx.currentTime < start) {
        const ms = (start-ctx.currentTime)*1000;
        await new Promise(resolve=>setTimeout(resolve,Math.max(1,ms-1)));
      }
    };
  }
  return {prepare,stop,clear,sample,seek(n,fps) { offset = sampleAt(n,fps); }};
}
