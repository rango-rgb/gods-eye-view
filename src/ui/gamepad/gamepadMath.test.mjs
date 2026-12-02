import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUTTON,
  HOLD_MS,
  createButtonTracker,
  enuBasis,
  headingPitchAt,
  identifyController,
  orbitFollowOffset,
  orbitStep,
  panStep,
  pitchLimitsForRange,
  radialDeadzone,
  readIntent,
  responseCurve,
  smoothToward,
  wrapPi,
} from './gamepadMath.js';

const DEG = Math.PI / 180;
const close = (a, b, eps = 1e-9) =>
  assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);

test('identifies a Switch Pro Controller from Chrome, Firefox and Safari ids', () => {
  for (const id of [
    'Pro Controller (STANDARD GAMEPAD Vendor: 057e Product: 2009)',
    '057e-2009-Pro Controller',
    'Pro Controller',
  ]) {
    const c = identifyController(id, 'standard');
    assert.equal(c.family, 'nintendo', id);
    assert.equal(c.name, 'Pro Controller');
    assert.equal(c.singleJoyCon, false);
    assert.equal(c.labels.faceRight, 'A');
    assert.equal(c.labels.faceBottom, 'B');
    assert.equal(c.labels.triggerRight, 'ZR');
  }
});

test('a Joy-Con pair is a full controller; one Joy-Con is flagged', () => {
  const pair = identifyController(
    'Joy-Con L+R (STANDARD GAMEPAD Vendor: 057e Product: 200e)',
  );
  assert.equal(pair.family, 'nintendo');
  assert.equal(pair.singleJoyCon, false);
  const one = identifyController('Joy-Con (R) (Vendor: 057e Product: 2007)', '');
  assert.equal(one.singleJoyCon, true);
  assert.equal(one.standard, false);
});

test('names Xbox, PlayStation and unknown controllers with their own labels', () => {
  assert.equal(
    identifyController('Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)').labels.faceBottom,
    'A',
  );
  assert.equal(
    identifyController('DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)').labels.faceBottom,
    '✕',
  );
  const generic = identifyController('8BitDo SN30 Pro');
  assert.equal(generic.family, 'generic');
  assert.equal(generic.labels.faceBottom, 'Bottom');
});

test('radial dead zone ignores drift and still reaches full deflection', () => {
  assert.deepEqual(radialDeadzone(0.08, -0.09), { x: 0, y: 0 });
  const full = radialDeadzone(1, 0);
  close(full.x, 1);
  close(full.y, 0);
  // Just past the inner edge creeps up from zero instead of jumping.
  assert.ok(radialDeadzone(0.16, 0).x < 0.05);
  // Direction is kept.
  const diag = radialDeadzone(0.5, 0.5);
  close(diag.x, diag.y);
  assert.deepEqual(radialDeadzone(NaN, undefined), { x: 0, y: 0 });
});

test('response curve is odd, finer near the centre and exact at the ends', () => {
  close(responseCurve(1), 1);
  close(responseCurve(-1), -1);
  close(responseCurve(0), 0);
  assert.ok(responseCurve(0.3) < 0.3);
  close(responseCurve(-0.4), -responseCurve(0.4));
});

test('smoothing is frame-rate independent and settles on the target', () => {
  let a = 0;
  for (let i = 0; i < 6; i += 1) a = smoothToward(a, 1, 5, 1 / 60);
  const b = smoothToward(0, 1, 5, 6 / 60);
  close(a, b, 1e-12);
  assert.equal(smoothToward(0.99995, 1, 5, 1 / 60), 1);
  assert.equal(smoothToward(0.5, 1, 5, 0), 0.5);
});

test('readIntent flips stick y, honours invert, and reads analogue or digital triggers', () => {
  const buttons = Array.from({ length: 17 }, () => ({ pressed: false, value: 0 }));
  buttons[BUTTON.triggerRight] = { pressed: true, value: 1 };
  buttons[BUTTON.faceRight] = { pressed: true, value: 1 };
  const pad = { axes: [0, -1, 0, -1], buttons };
  const intent = readIntent(pad);
  close(intent.pan.y, 1);
  close(intent.look.y, 1);
  close(intent.zoom, 1);
  assert.ok(intent.pressed.has(BUTTON.faceRight));
  assert.ok(!intent.pressed.has(BUTTON.faceBottom));
  close(readIntent(pad, { invertY: true }).look.y, -1);
  // A digital ZL (Switch) reads as full.
  buttons[BUTTON.triggerRight] = { pressed: false, value: 0 };
  buttons[BUTTON.triggerLeft] = { pressed: true, value: 0 };
  close(readIntent(pad).zoom, -1);
});

test('button tracker: plain buttons tap on press, holdable ones tap on a short release or hold once', () => {
  const tracker = createButtonTracker({ holdable: [BUTTON.faceBottom] });
  let r = tracker.update(new Set([BUTTON.faceRight, BUTTON.faceBottom]), 0);
  assert.deepEqual(r.taps, [BUTTON.faceRight]);
  assert.deepEqual(r.downs.sort(), [BUTTON.faceBottom, BUTTON.faceRight].sort());
  r = tracker.update(new Set([BUTTON.faceRight, BUTTON.faceBottom]), 100);
  assert.deepEqual(r.taps, []);
  r = tracker.update(new Set(), 200);
  assert.deepEqual(r.taps, [BUTTON.faceBottom]);
  assert.deepEqual(r.ups.sort(), [BUTTON.faceBottom, BUTTON.faceRight].sort());

  tracker.update(new Set([BUTTON.faceBottom]), 1000);
  r = tracker.update(new Set([BUTTON.faceBottom]), 1000 + HOLD_MS);
  assert.deepEqual(r.holds, [BUTTON.faceBottom]);
  r = tracker.update(new Set([BUTTON.faceBottom]), 1000 + HOLD_MS * 2);
  assert.deepEqual(r.holds, []);
  r = tracker.update(new Set(), 1000 + HOLD_MS * 3);
  assert.deepEqual(r.taps, [], 'a hold does not also tap');
});

test('pitch limits close toward straight down as the camera backs off', () => {
  const near = pitchLimitsForRange(1_000);
  const mid = pitchLimitsForRange(800_000);
  const far = pitchLimitsForRange(20_000_000);
  close(near.max, -4 * DEG);
  close(far.max, -65 * DEG);
  assert.ok(mid.max < near.max && mid.max > far.max);
  assert.ok(near.min < -89.99 * DEG);
});

test('orbitStep turns, tilts within limits, and zooms by ratio', () => {
  const start = { heading: 0, pitch: -45 * DEG, range: 10_000 };
  const turned = orbitStep(start, { turn: 1, tilt: 0, zoom: 0 }, 0.5);
  assert.ok(turned.heading > 0);
  close(turned.range, 10_000);
  const zoomed = orbitStep(start, { turn: 0, tilt: 0, zoom: 1 }, 1);
  assert.ok(zoomed.range < 10_000 / 4.5 && zoomed.range > 10_000 / 5.5);
  const tilted = orbitStep(start, { turn: 0, tilt: 1, zoom: 0 }, 10);
  close(tilted.pitch, pitchLimitsForRange(10_000).max);
  const down = orbitStep(start, { turn: 0, tilt: -1, zoom: 0 }, 10);
  close(down.pitch, pitchLimitsForRange(10_000).min);
  // Backing far out while tilted brings the view down toward the planet.
  const out = orbitStep(
    { heading: 0, pitch: -10 * DEG, range: 5_000_000 },
    { turn: 0, tilt: 0, zoom: -1 },
    1,
  );
  assert.ok(out.pitch <= pitchLimitsForRange(out.range).max + 1e-12);
  assert.ok(orbitStep(start, { turn: 0, tilt: 0, zoom: 1 }, 100).range >= 60);
});

test('panStep moves along the heading and wraps longitude', () => {
  const north = panStep({ lon: 0, lat: 0 }, 0, 111_195, 0);
  close(north.lat, 1, 1e-3);
  close(north.lon, 0, 1e-9);
  const east = panStep({ lon: 0, lat: 0 }, 0, 0, 111_195);
  close(east.lon, 1, 1e-3);
  const facingEast = panStep({ lon: 0, lat: 0 }, 90 * DEG, 111_195, 0);
  close(facingEast.lon, 1, 1e-3);
  close(facingEast.lat, 0, 1e-9);
  const wrapped = panStep({ lon: 179.9, lat: 0 }, 90 * DEG, 50_000, 0);
  assert.ok(wrapped.lon < -179);
  assert.ok(panStep({ lon: 0, lat: 84.9 }, 0, 1e6, 0).lat <= 85);
});

test('headingPitchAt reads a direction in the pivot east-north-up frame', () => {
  const { east, north, up } = enuBasis(10, 45);
  const c = Math.cos(30 * DEG);
  const s = Math.sin(30 * DEG);
  // Looking north-east, 30° below the horizon.
  const dir = {
    x: (east.x + north.x) * Math.SQRT1_2 * c - up.x * s,
    y: (east.y + north.y) * Math.SQRT1_2 * c - up.y * s,
    z: (east.z + north.z) * Math.SQRT1_2 * c - up.z * s,
  };
  const hp = headingPitchAt(dir, 10, 45, 0);
  close(hp.heading, 45 * DEG, 1e-9);
  close(hp.pitch, -30 * DEG, 1e-9);
  // Straight down: the heading falls back to the camera's own.
  const nadir = headingPitchAt({ x: -up.x, y: -up.y, z: -up.z }, 10, 45, 1.25);
  close(nadir.heading, 1.25);
  close(nadir.pitch, -90 * DEG, 1e-9);
});

test('a steep view takes its heading from the top of the screen, not a sliver of drift', () => {
  // Regression: from orbit the picked pivot sat half a degree north of the
  // point below the eye, so a north-up nadir view read as facing south and
  // the left stick panned backwards.
  const { north, up } = enuBasis(-99.1, 38.96);
  const s = Math.sin(0.5 * DEG);
  const c = Math.cos(0.5 * DEG);
  const direction = {
    x: -up.x * c - north.x * s,
    y: -up.y * c - north.y * s,
    z: -up.z * c - north.z * s,
  };
  // The drift is ignored: without an up vector the camera's heading stands.
  close(headingPitchAt(direction, -99.1, 38.96, 0.7).heading, 0.7);
  // With one, the top of the screen (north here) gives the heading.
  const hp = headingPitchAt(direction, -99.1, 38.96, 0.7, north);
  close(hp.heading, 0, 1e-9);
  // ...and the eye stays over the pivot rather than swinging across it.
  close(hp.pitch, -90 * DEG, 1e-9);
});

test('orbitFollowOffset swings clockwise, clamps elevation and scales range', () => {
  // Eye due south of the target, 45° up: looking north.
  const r = 1000;
  const off = { x: 0, y: -r * Math.SQRT1_2, z: r * Math.SQRT1_2 };
  const turned = orbitFollowOffset(off, { turn: 1, tilt: 0, zoom: 0 }, 0.2);
  // Turning the view right swings the eye toward the west of the target.
  assert.ok(turned.x < 0);
  close(Math.hypot(turned.x, turned.y, turned.z), r, 1e-6);
  const lowered = orbitFollowOffset(off, { turn: 0, tilt: 1, zoom: 0 }, 100);
  close(Math.atan2(lowered.z, Math.hypot(lowered.x, lowered.y)), 3 * DEG, 1e-9);
  const zoomed = orbitFollowOffset(off, { turn: 0, tilt: 0, zoom: 1 }, 1);
  assert.ok(Math.hypot(zoomed.x, zoomed.y, zoomed.z) < r / 4);
  assert.equal(orbitFollowOffset({ x: 0, y: 0, z: 0 }, { turn: 1, tilt: 0, zoom: 0 }, 1), null);
});

test('wrapPi keeps angles in range', () => {
  close(wrapPi(3 * Math.PI), Math.PI - 2 * Math.PI);
  close(wrapPi(-Math.PI / 2), -Math.PI / 2);
});
