import { sourceFrameAt } from './motion-offsets.js';

export function roundSourceFrame(value) {
  return Math.round(value * 1e9) / 1e9;
}

export function activeSpeedWindow(frame, fps = 24, speedWindows = []) {
  if (!Array.isArray(speedWindows) || !speedWindows.length || !Number.isFinite(fps) || fps <= 0) return null;
  const seconds = (frame - 1) / fps;
  if (frame <= 1) {
    return speedWindows.find((window) => window.start === 0 && window.end > 0) ?? null;
  }
  return speedWindows.find((window) => window.start < seconds && seconds <= window.end) ?? null;
}

export function editorialFrameAt(frame, interval) {
  if (!interval) return frame;
  const { start_frame: start, end_frame: end } = interval;
  return frame >= start && frame < end + 1 ? Math.max(start, end - (frame - start)) : frame;
}

export function describeTransportClock(frame, animation = {}, authoredFrame) {
  const frames = Math.max(1, Number(animation?.frames) || 1);
  const fps = Number(animation?.fps) > 0 ? Number(animation.fps) : 24;
  const speedWindows = Array.isArray(animation?.speed_windows) ? animation.speed_windows : [];
  const screenFrame = Math.min(Math.max(Number(frame) || 1, 1), frames);
  const contentFrame = authoredFrame ?? screenFrame;
  const sourceFrame = roundSourceFrame(sourceFrameAt(contentFrame, fps, speedWindows));
  const window = activeSpeedWindow(contentFrame, fps, speedWindows);
  const rate = window ? Number(window.rate) : 1;
  const worldFrozen = rate === 0;
  const rateKind = worldFrozen ? 'frozen' : rate < 1 ? 'slow' : rate > 1 ? 'fast' : 'normal';
  return {
    screenFrame,
    frames,
    fps,
    sourceFrame,
    screenSeconds: (screenFrame - 1) / fps,
    sourceSeconds: (sourceFrame - 1) / fps,
    rate,
    rateKind,
    worldFrozen,
    window,
  };
}
