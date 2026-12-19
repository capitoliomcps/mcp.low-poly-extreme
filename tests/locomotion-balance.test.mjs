import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { engine } from '../scripts/node-scene.mjs';
import { simulateLocomotion } from '../scripts/locomotion.mjs';

test('inverse dynamics probe reports the solved whole-body acceleration and floor residual', async () => {
  const spec = JSON.parse(await readFile(new URL('../examples/marcha-dinamica.json', import.meta.url)));
  let samples = 0, movingLimbs = false;
  await simulateLocomotion(spec, { runtime: await engine(), tune: { control: 'id' },
    probe: ({ actors: [actor], t }) => {
      const b = actor.idBalance;
      if (!b) return;
      assert.equal(b.time, t);
      for (let i = 0; i < 3; i++) {
        const expected = (b.ground[i] + b.residual[i]) / actor.body.mass - (i === 1 ? 9.81 : 0);
        assert.ok(Math.abs(b.com[i] - expected) < 1e-6);
        if (Math.abs(b.com[i] - b.pelvis[i]) > .01) movingLimbs = true;
      }
      samples++;
    } });
  assert.ok(samples > 0 && movingLimbs);
});
