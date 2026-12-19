import { cutFrame, directedClock } from './directed-state.js';

// Only a continued actor uses the original clocks. The camera and sampled props
// still live on the screen timeline of the new scene.
export function cutEditRange(scene, id, local = false) {
  const cut = scene?.direction?.continuation;
  if (!cut || !scene.direction.performances.some(item => item.actor === id)) return null;
  const at = frame => directedClock(scene, frame, id);
  const field = local ? 'localFrame' : 'sourceFrame';
  const first = at(1)[field], last = at(cut.frames)[field];
  const edit = cut.timeline === 'video' && cut.animation.editorial_reverse;
  let error;
  if (cut.mode === 'pose') error = 'O recorte mantém uma pose fixa. Edite a atuação na cena de origem.';
  else if (edit && cut.frame <= edit.end_frame && cutFrame(cut, cut.frames) >= edit.start_frame) {
    error = 'O recorte contém um reverso. Edite a atuação na origem ou recorte na ordem da cena.';
  } else if (last - first < 1e-8) {
    error = 'O relógio da atuação está parado neste trecho do recorte. Escolha outro intervalo.';
  } else if (local && last > 7200) {
    error = 'A rota ultrapassa o limite de 7200 quadros da atuação. Escolha outro recorte.';
  }
  return { cut, at, first, last, error };
}
