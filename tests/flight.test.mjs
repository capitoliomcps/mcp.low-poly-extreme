import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { flightStateAt, simulateFlight } from '../web/flight.js';

test('controlled flight turns under bank and keeps horizontal momentum through touchdown', async () => {
  const { flight, objects } = JSON.parse(await readFile(
    new URL('../examples/extreme-voo-controlado.json', import.meta.url), 'utf8'));
  const initial = objects.find(object => object.id === flight.object_id).location;
  const track = simulateFlight(flight, initial, 7.5);
  const straight = simulateFlight({
    ...flight, controls: flight.controls.map(control => ({ ...control, bank: 0 })),
  }, initial, 7.5);
  const phases = [0, 3, 5, 7].map(seconds => flightStateAt(track, seconds).phase);
  assert.deepEqual(phases, ['runway', 'airborne', 'rollout', 'stopped']);
  assert.ok(Math.abs(track.touchdown.position[1] - straight.touchdown.position[1]) > 5);
  const { seconds, position, velocity } = track.touchdown;
  const speed = Math.hypot(velocity[0], velocity[1]);
  const contact = flightStateAt(track, seconds);
  assert.deepEqual(contact.position, position);
  assert.equal(contact.speed, speed);
  const afterContact = flightStateAt(track, seconds + 0.001);
  assert.equal(afterContact.position[2], 0);
  assert.ok(afterContact.position[0] > position[0]);
  assert.ok(Math.abs(afterContact.speed - (speed - flight.brake / 1000)) < 1e-10);
  const rest = flightStateAt(track, track.stopped);
  assert.equal(rest.speed, 0);
  assert.ok(Math.abs(Math.hypot(rest.position[0] - position[0], rest.position[1] - position[1])
    - speed ** 2 / (2 * flight.brake)) < 1e-10);
  assert.deepEqual(rest, flightStateAt(track, 7.5));
});
