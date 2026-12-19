import test from 'node:test';
import assert from 'node:assert/strict';
import {loadedSlip, floorImpulse, peakImpulse10ms} from '../scripts/contact-window.mjs';

test('10 ms integrates the same load at both simulation rates', () => {
  for (const hz of [960, 1920]) {
    assert.equal(peakImpulse10ms(Array(40).fill(4000), hz), 40);
    assert.equal(peakImpulse10ms(Array(40).fill(0), hz), 0);
    assert.equal(peakImpulse10ms([1], hz), null);
  }
});

test('either edge can contain a fractional tick and separate impacts stay separate', () => {
  const pulse = [100, ...Array(9).fill(200)];
  for (const load of [pulse, pulse.slice().reverse()]) {
    const forces = [0, ...load, ...Array(30).fill(0), ...load, 0];
    assert.ok(Math.abs(peakImpulse10ms(forces, 960) - 1860/960) < 1e-10);
  }
});

test('floor impulse sums all contact points and excludes other bodies', () => {
  const floor = {parent: () => null};
  const otherBody = {parent: () => ({})};
  const world = {
    contactPairsWith(c, visit) { visit(floor); visit(otherBody); },
    contactPair(c, other, visit) {
      assert.equal(other, floor);
      for (const impulses of [[1, 2], [4]]) {
        visit({numContacts: () => impulses.length, contactImpulse: i => impulses[i]});
      }
    },
  };
  assert.equal(floorImpulse(world, {body: {collider: () => ({})}}), 7);
});

test('loaded slip handles both manifold orders, opposing speeds and unloaded ticks', () => {
  const foot = {body: {
    collider: () => ({}), translation: () => ({x: 3,y: 0,z: 0}),
    rotation: () => ({x:0,y:0,z:0,w:1}),
    velocityAtPoint: p => ({x:p.x-3,y:99,z:0}),
  }};
  for (const flipped of [true,false]) {
    const world = {
      contactPairsWith(c,visit) { visit({parent: () => null}); },
      contactPair(c,o,visit) {
        visit({numContacts: () => 2, contactImpulse: () => .025,
          [flipped?'localContactPoint2':'localContactPoint1']: i => ({x:i?1:-1,y:0,z:0})}, flipped);
      },
    };
    assert.equal(loadedSlip(world,foot,.001,1000),.001);
    assert.equal(loadedSlip(world,foot,.001,1001),0);
  }
});
