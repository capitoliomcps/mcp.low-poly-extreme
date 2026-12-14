// Both render paths use opaque frames in sRGB. Keep this function serializable for Chromium.
export function composite(ctx, outgoing, incoming, effect, step, duration) {
  const t = (step + 1) / (duration + 1);
  ctx.save();
  ctx.drawImage(outgoing,0,0);
  if (effect === 'dissolve') {
    ctx.globalAlpha = t;
    ctx.drawImage(incoming,0,0);
  } else {
    if (t > .5) ctx.drawImage(incoming,0,0);
    ctx.globalAlpha = 1 - Math.abs(2*t - 1);
    ctx.fillStyle = effect === 'white' ? '#fff' : '#000';
    ctx.fillRect(0,0,ctx.canvas.width,ctx.canvas.height);
  }
  ctx.restore();
}
