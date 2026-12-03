import assert from 'node:assert/strict';
import test from 'node:test';
import { BUTTON, identifyController, readIntent } from './gamepadMath.js';
import {
  SETUP_SKIP_MS,
  SETUP_STEPS,
  applyProfile,
  classifyAxes,
  createSetupSession,
  describeRaw,
  guessProfile,
  hatDirections,
  validProfile,
} from './gamepadProfile.js';

const HAT_REST = 3.2857;
/** A raw HID pad: sticks 0 1 2 5, triggers resting at −1 on 3 4, hat on 9. */
function rawPad({ axes = {}, pressed = [] } = {}) {
  const a = [0, 0, 0, -1, -1, 0, 0, 0, 0, HAT_REST];
  for (const [i, v] of Object.entries(axes)) a[i] = v;
  const buttons = Array.from({ length: 14 }, (_, i) => ({
    pressed: pressed.includes(i),
    value: pressed.includes(i) ? 1 : 0,
  }));
  return { axes: a, buttons, mapping: '', id: 'Wireless Controller' };
}

test('"Wireless Controller" without a vendor id is not taken for a Sony pad', () => {
  const c = identifyController('Wireless Controller', '');
  assert.equal(c.family, 'generic');
  assert.equal(c.standard, false);
  assert.equal(c.labels.faceRight, 'A / ○');
  // With Sony's vendor id it still is.
  assert.equal(
    identifyController('Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 05c4)', 'standard').family,
    'playstation',
  );
  // Firefox writes vendor ids without leading zeros.
  assert.equal(identifyController('57e-2009-Pro Controller', '').family, 'nintendo');
});

test('hat readings decode to directions, rest to none', () => {
  assert.deepEqual(hatDirections(-1), ['up']);
  assert.deepEqual(hatDirections(0.714286), ['left']);
  assert.deepEqual(hatDirections(-0.714286), ['up', 'right']);
  assert.deepEqual(hatDirections(HAT_REST), []);
  assert.deepEqual(hatDirections(1.2857), []);
});

test('axes are sorted into sticks, triggers and hats by how they rest', () => {
  assert.deepEqual(classifyAxes(rawPad().axes), {
    sticks: [0, 1, 2, 5, 6, 7, 8],
    triggers: [3, 4],
    hats: [9],
  });
});

test('the guess reads a raw HID pad as a standard one', () => {
  const profile = guessProfile(rawPad());
  const sticks = applyProfile(rawPad({ axes: { 0: 0.5, 1: -1, 2: 0.25, 5: 1 } }), profile);
  assert.deepEqual(sticks.axes, [0.5, -1, 0.25, 1]);
  // Raw order left, bottom, right, top: raw 1 is the bottom face button.
  const bottom = applyProfile(rawPad({ pressed: [1] }), profile);
  assert.ok(bottom.buttons[BUTTON.faceBottom].pressed);
  assert.ok(!bottom.buttons[BUTTON.faceRight].pressed);
  const right = applyProfile(rawPad({ pressed: [2] }), profile);
  assert.ok(right.buttons[BUTTON.faceRight].pressed);
  // Bumpers stay where they were.
  assert.ok(applyProfile(rawPad({ pressed: [5] }), profile).buttons[BUTTON.bumperRight].pressed);
  // Analogue trigger on an axis resting at −1.
  const half = applyProfile(rawPad({ axes: { 4: 0 } }), profile);
  assert.ok(Math.abs(half.buttons[BUTTON.triggerRight].value - 0.5) < 1e-9);
  // D-pad on the hat, diagonals included.
  const upRight = applyProfile(rawPad({ axes: { 9: -0.714286 } }), profile);
  assert.ok(upRight.buttons[BUTTON.dpadUp].pressed);
  assert.ok(upRight.buttons[BUTTON.dpadRight].pressed);
  assert.ok(!upRight.buttons[BUTTON.dpadDown].pressed);
  const rest = applyProfile(rawPad(), profile);
  assert.ok(rest.buttons.every((b) => !b.pressed));
  // And the translated pad drives the sticks downstream.
  const intent = readIntent(applyProfile(rawPad({ axes: { 1: -1 } }), profile));
  assert.ok(intent.pan.y > 0.99);
});

test('without that translation the raw pad would steer from its triggers', () => {
  // Regression: raw axis 3 is a trigger resting at −1, read as the right
  // stick held down, while the real right stick (axis 5) went unread.
  const intent = readIntent(rawPad({ axes: { 5: -1 } }));
  assert.ok(intent.look.y > 0.99, 'trigger at rest reads as a full tilt');
  const fixed = readIntent(applyProfile(rawPad(), guessProfile(rawPad())));
  assert.equal(Math.abs(fixed.look.y), 0);
});

/** Feed setup a reading, a few frames apart. */
function runner(session, start = 0) {
  let now = start;
  return (pad, frames = 1) => {
    let state;
    for (let i = 0; i < frames; i += 1) {
      now += 50;
      state = session.update(pad, now);
    }
    return state;
  };
}

test('setup learns sticks, buttons, axis triggers and hat directions', () => {
  // A pad whose sticks are on 0 1 3 4 and whose layout the guess gets wrong.
  const odd = (over = {}) => rawPad(over);
  const session = createSetupSession(guessProfile(odd()), 0);
  const step = runner(session);
  // Still holding the button that opened setup: it waits.
  assert.equal(step(odd({ pressed: [8] }), 20).phase, 'settle');
  assert.equal(step(odd(), 14).phase, 'ask');
  const answers = {
    'left-up': odd({ axes: { 1: -1 } }),
    'left-right': odd({ axes: { 0: 1 } }),
    'right-up': odd({ axes: { 7: 1 } }), // inverted, on an odd axis
    'right-right': odd({ axes: { 6: 1 } }),
    select: odd({ pressed: [0] }),
    back: odd({ pressed: [1] }),
    'zoom-in': odd({ axes: { 4: 1 } }), // analogue trigger on an axis only
    'dpad-up': odd({ axes: { 9: -1 } }),
    layers: odd({ pressed: [8] }), // the button held when setup opened
  };
  let state;
  for (const s of SETUP_STEPS) {
    const answer = answers[s.id];
    if (answer) {
      state = step(answer, 2);
      assert.equal(state.phase, 'release', s.id);
      state = step(odd(), 2);
    } else {
      state = step(odd(), Math.ceil(SETUP_SKIP_MS / 50) + 1);
    }
  }
  assert.equal(state.phase, 'done');
  const learned = session.profile();
  assert.equal(learned.learned, true);
  const use = (pad) => applyProfile(pad, learned);
  // Right x then right y: axis 6 pushed right, axis 7 (inverted) pushed up.
  assert.deepEqual(use(odd({ axes: { 7: 1, 6: 1 } })).axes.slice(2), [1, -1]);
  assert.ok(use(odd({ pressed: [0] })).buttons[BUTTON.faceRight].pressed);
  assert.ok(use(odd({ axes: { 4: 1 } })).buttons[BUTTON.triggerRight].pressed);
  assert.ok(use(odd({ axes: { 9: -1 } })).buttons[BUTTON.dpadUp].pressed);
  assert.ok(use(odd({ pressed: [8] })).buttons[BUTTON.select].pressed);
  // Skipped steps keep the guess: L and R are still raw 4 and 5.
  assert.ok(use(odd({ pressed: [5] })).buttons[BUTTON.bumperRight].pressed);
  assert.ok(validProfile(learned));
});

test('a stick step ignores an axis already taken and waits for a let-go', () => {
  const session = createSetupSession(guessProfile(rawPad()), 0);
  const step = runner(session);
  step(rawPad(), 14);
  step(rawPad({ axes: { 1: -1 } }), 1);
  // Held: no new step until released.
  assert.equal(step(rawPad({ axes: { 1: -1 } }), 5).phase, 'release');
  assert.equal(step(rawPad(), 1).index, 1);
  // Pushing the same axis for "left right" is not taken again.
  assert.equal(step(rawPad({ axes: { 1: 1 } }), 2).phase, 'ask');
});

test('stick steps wait for an answer instead of skipping', () => {
  const session = createSetupSession(guessProfile(rawPad()), 0);
  const step = runner(session);
  step(rawPad(), 14);
  const idle = step(rawPad(), Math.ceil((SETUP_SKIP_MS * 3) / 50));
  assert.equal(idle.index, 0);
  assert.equal(idle.skipInMs, 0);
  assert.equal(step(rawPad({ axes: { 1: -1 } }), 1).phase, 'release');
});

test('stored profiles are checked before use', () => {
  assert.ok(validProfile(guessProfile(rawPad())));
  assert.equal(validProfile(null), null);
  assert.equal(validProfile({ version: 99, axes: [], buttons: [] }), null);
  assert.equal(
    validProfile({ version: 1, axes: [{ i: -1, sign: 1 }], buttons: [] }),
    null,
  );
  assert.equal(
    validProfile({ version: 1, axes: [], buttons: [[{ kind: 'nope', i: 0 }]] }),
    null,
  );
});

test('describeRaw shows axes and pressed buttons', () => {
  assert.equal(
    describeRaw({ axes: [0, -1], buttons: [{ pressed: false }, { pressed: true }] }),
    'axes 0:0.00 1:-1.00 · buttons 1',
  );
});
