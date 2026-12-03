/**
 * @module ui/gamepad/gamepadProfile
 * @description Controllers the browser does not map to the W3C "standard"
 * layout (`Gamepad.mapping === ''`): many third-party Switch-style pads,
 * some Bluetooth modes and some browser/OS pairs. Their sticks, triggers
 * and D-pad arrive as raw HID axes and buttons in the device's own order.
 *
 * A profile translates one controller's raw input into the standard shape
 * the rest of controller support reads, so nothing downstream changes. A
 * profile is either guessed from the raw layout ({@link guessProfile}) or
 * learned by asking the person to move each control once
 * ({@link createSetupSession}); learned ones are kept per `Gamepad.id`.
 *
 * Pure: no DOM, no Gamepad API, runs under `node --test`.
 */
import { BUTTON } from './gamepadMath.js';

export const PROFILE_VERSION = 1;
const STANDARD_BUTTON_COUNT = 18;

/** An axis this far from its rest counts as moved, in setup. */
const SETUP_MOVE = 0.6;
/** And this close counts as let go. */
const SETUP_REST = 0.3;
/** An axis resting beyond ±1 is a hat switch (a D-pad on one axis). */
const HAT_REST = 1.05;
/** Hat readings (Chrome/DirectInput): eight directions from up, clockwise. */
const HAT_VALUES = Object.freeze([
  { value: -1, dirs: ['up'] },
  { value: -0.714286, dirs: ['up', 'right'] },
  { value: -0.428571, dirs: ['right'] },
  { value: -0.142857, dirs: ['down', 'right'] },
  { value: 0.142857, dirs: ['down'] },
  { value: 0.428571, dirs: ['down', 'left'] },
  { value: 0.714286, dirs: ['left'] },
  { value: 1, dirs: ['up', 'left'] },
]);
const HAT_MATCH = 0.08;

/** The direction set a hat reading means, or an empty list at rest. */
export function hatDirections(value) {
  if (!Number.isFinite(value) || Math.abs(value) > 1 + HAT_MATCH) return [];
  let best = null;
  for (const entry of HAT_VALUES) {
    const d = Math.abs(entry.value - value);
    if (d <= HAT_MATCH && (!best || d < best.d)) best = { d, entry };
  }
  return best ? best.entry.dirs : [];
}

const HAT_DIR_OF_BUTTON = Object.freeze({
  [BUTTON.dpadUp]: 'up',
  [BUTTON.dpadDown]: 'down',
  [BUTTON.dpadLeft]: 'left',
  [BUTTON.dpadRight]: 'right',
});

const num = (v) => (Number.isFinite(v) ? v : 0);
const rawValue = (b) =>
  b == null ? 0 : typeof b === 'object' ? num(b.value) : num(b);
const rawPressed = (b) =>
  b == null
    ? false
    : typeof b === 'object'
      ? Boolean(b.pressed) || num(b.value) > 0.5
      : num(b) > 0.5;

/**
 * The common raw (DirectInput / HID) order: left, bottom, right and top
 * face buttons, then L, R, ZL, ZR, select, start, stick presses, home and
 * capture. Switch-style pads (Y B A X ...) and Sony pads in raw mode
 * (□ ✕ ○ △ ...) both report this order. Index = raw, value = standard.
 */
const RAW_HID_TO_STANDARD = Object.freeze([
  BUTTON.faceLeft,
  BUTTON.faceBottom,
  BUTTON.faceRight,
  BUTTON.faceTop,
  BUTTON.bumperLeft,
  BUTTON.bumperRight,
  BUTTON.triggerLeft,
  BUTTON.triggerRight,
  BUTTON.select,
  BUTTON.start,
  BUTTON.stickLeft,
  BUTTON.stickRight,
  BUTTON.home,
  BUTTON.capture,
]);

/**
 * Sort the raw axes by how they rest: hat switches beyond ±1, triggers
 * resting at an end (−1 or 1), sticks near 0.
 * @param {ArrayLike<number>} rest Axis readings with nothing touched.
 */
export function classifyAxes(rest) {
  const sticks = [];
  const triggers = [];
  const hats = [];
  for (let i = 0; i < (rest?.length ?? 0); i += 1) {
    const v = num(rest[i]);
    if (Math.abs(v) > HAT_REST) hats.push(i);
    else if (Math.abs(v) > 0.9) triggers.push(i);
    else sticks.push(i);
  }
  return { sticks, triggers, hats };
}

/**
 * A best guess for a controller the browser does not map, from how its axes
 * rest and how many buttons it has. Good for the common raw layouts; the
 * setup session fixes the rest.
 * @param {{axes: ArrayLike<number>, buttons: ArrayLike<unknown>}} rest A
 *   reading with nothing touched.
 * @returns {object} A profile.
 */
export function guessProfile(rest) {
  const restAxes = Array.from(rest?.axes ?? [], num);
  const { sticks, triggers, hats } = classifyAxes(restAxes);
  // Sticks in axis order: left x, left y, right x, right y. A common Sony /
  // HID layout puts the analogue triggers between right x and right y
  // (0 1 2 [3 4] 5); triggers that rest at −1 are already set aside above.
  const stickAxis = (n) =>
    sticks[n] === undefined ? null : { i: sticks[n], sign: 1 };
  const axes = [stickAxis(0), stickAxis(1), stickAxis(2), stickAxis(3)];
  const buttons = new Array(STANDARD_BUTTON_COUNT).fill(null);
  const rawCount = rest?.buttons?.length ?? 0;
  RAW_HID_TO_STANDARD.forEach((std, raw) => {
    if (raw < rawCount) buttons[std] = [{ kind: 'button', i: raw }];
  });
  // Analogue triggers on axes add to (or stand in for) the trigger buttons.
  const triggerSource = (i) => ({
    kind: 'axis',
    i,
    rest: restAxes[i],
    dir: restAxes[i] < 0 ? 1 : -1,
  });
  if (triggers.length >= 2) {
    buttons[BUTTON.triggerLeft] = [
      ...(buttons[BUTTON.triggerLeft] ?? []),
      triggerSource(triggers[0]),
    ];
    buttons[BUTTON.triggerRight] = [
      ...(buttons[BUTTON.triggerRight] ?? []),
      triggerSource(triggers[1]),
    ];
  }
  if (hats.length) {
    for (const std of Object.keys(HAT_DIR_OF_BUTTON))
      buttons[std] = [{ kind: 'hat', i: hats[0], dir: HAT_DIR_OF_BUTTON[std] }];
  } else if (rawCount >= 18) {
    // No hat: a D-pad as buttons 12-15 after the 12 above, home at 16.
    buttons[BUTTON.home] = [{ kind: 'button', i: 16 }];
    buttons[BUTTON.capture] =
      rawCount > 17 ? [{ kind: 'button', i: 17 }] : null;
    buttons[BUTTON.dpadUp] = [{ kind: 'button', i: 12 }];
    buttons[BUTTON.dpadDown] = [{ kind: 'button', i: 13 }];
    buttons[BUTTON.dpadLeft] = [{ kind: 'button', i: 14 }];
    buttons[BUTTON.dpadRight] = [{ kind: 'button', i: 15 }];
  }
  return { version: PROFILE_VERSION, learned: false, axes, buttons };
}

function sourceValue(source, rawAxes, rawButtons) {
  if (!source) return 0;
  if (source.kind === 'button') return rawValue(rawButtons[source.i]);
  if (source.kind === 'axis') {
    const v = num(rawAxes[source.i]);
    const span = source.dir > 0 ? 1 - source.rest : 1 + source.rest;
    const moved = ((v - source.rest) * source.dir) / Math.max(0.5, span);
    return Math.max(0, Math.min(1, moved));
  }
  if (source.kind === 'hat') {
    const v = num(rawAxes[source.i]);
    if (source.dir) return hatDirections(v).includes(source.dir) ? 1 : 0;
    return Math.abs(v - source.value) <= HAT_MATCH ? 1 : 0;
  }
  return 0;
}

/**
 * A raw reading in the standard shape: four stick axes and eighteen
 * buttons in standard positions.
 * @param {{axes: ArrayLike<number>, buttons: ArrayLike<unknown>}} raw
 * @param {object} profile
 * @returns {{axes: number[], buttons: Array<{pressed: boolean, value: number}>}}
 */
export function applyProfile(raw, profile) {
  const rawAxes = raw?.axes ?? [];
  const rawButtons = raw?.buttons ?? [];
  const axes = (profile?.axes ?? []).map((a) =>
    a ? Math.max(-1, Math.min(1, num(rawAxes[a.i]) * a.sign)) : 0,
  );
  while (axes.length < 4) axes.push(0);
  const buttons = [];
  for (let std = 0; std < STANDARD_BUTTON_COUNT; std += 1) {
    const sources = profile?.buttons?.[std] ?? null;
    let value = 0;
    for (const source of sources ?? [])
      value = Math.max(value, sourceValue(source, rawAxes, rawButtons));
    buttons.push({ pressed: value > 0.5, value });
  }
  return { axes, buttons };
}

/** What setup asks for, in order. `role` is a stick axis or a standard button. */
export const SETUP_STEPS = Object.freeze([
  { kind: 'stick', role: 1, toward: 'up', id: 'left-up' },
  { kind: 'stick', role: 0, toward: 'right', id: 'left-right' },
  { kind: 'stick', role: 3, toward: 'up', id: 'right-up' },
  { kind: 'stick', role: 2, toward: 'right', id: 'right-right' },
  { kind: 'button', role: BUTTON.faceRight, id: 'select' },
  { kind: 'button', role: BUTTON.faceBottom, id: 'back' },
  { kind: 'button', role: BUTTON.triggerRight, id: 'zoom-in' },
  { kind: 'button', role: BUTTON.triggerLeft, id: 'zoom-out' },
  { kind: 'button', role: BUTTON.bumperRight, id: 'style-next' },
  { kind: 'button', role: BUTTON.bumperLeft, id: 'style-prev' },
  { kind: 'button', role: BUTTON.start, id: 'guide' },
  { kind: 'button', role: BUTTON.faceLeft, id: 'hud' },
  { kind: 'button', role: BUTTON.faceTop, id: 'detection' },
  { kind: 'button', role: BUTTON.dpadUp, id: 'dpad-up' },
  { kind: 'button', role: BUTTON.dpadDown, id: 'dpad-down' },
  { kind: 'button', role: BUTTON.dpadLeft, id: 'dpad-left' },
  { kind: 'button', role: BUTTON.dpadRight, id: 'dpad-right' },
  { kind: 'button', role: BUTTON.select, id: 'layers' },
  { kind: 'button', role: BUTTON.stickLeft, id: 'stick-left-press' },
  { kind: 'button', role: BUTTON.stickRight, id: 'stick-right-press' },
  { kind: 'button', role: BUTTON.home, id: 'home' },
]);

/** No input for this long skips a step (milliseconds). */
export const SETUP_SKIP_MS = 7000;
/** Hold still this long before setup starts (milliseconds). */
const SETUP_SETTLE_MS = 600;
const SETUP_SETTLE_GIVE_UP_MS = 4000;

const cloneProfile = (p) => JSON.parse(JSON.stringify(p));

/**
 * The step machine behind "set up your controller": settle, then for each
 * step wait for one control to move from rest, record it, and wait for it
 * to be let go. Steps nobody answers within {@link SETUP_SKIP_MS} keep the
 * starting profile's answer.
 * @param {object} start The profile to refine (a guess or an earlier one).
 * @param {number} now Milliseconds.
 */
export function createSetupSession(start, now) {
  const profile = cloneProfile(start);
  profile.learned = true;
  let phase = 'settle';
  let index = 0;
  let since = now;
  let rest = null;
  let lastSeenMoving = now;
  const startedAt = now;
  const usedAxes = new Set();

  const isAtRest = (raw) => {
    if (!rest) return false;
    const axes = raw?.axes ?? [];
    for (let i = 0; i < axes.length; i += 1)
      if (Math.abs(num(axes[i]) - num(rest.axes[i])) > SETUP_REST) return false;
    const buttons = raw?.buttons ?? [];
    for (let i = 0; i < buttons.length; i += 1)
      if (rawPressed(buttons[i]) && !rest.pressed.has(i)) return false;
    return true;
  };

  /** The control that moved most from rest, for this step's kind. */
  const detect = (raw, step) => {
    const axes = raw?.axes ?? [];
    let best = null;
    for (let i = 0; i < axes.length; i += 1) {
      const r = num(rest.axes[i]);
      const v = num(axes[i]);
      const delta = v - r;
      if (Math.abs(delta) < SETUP_MOVE) continue;
      const hat = Math.abs(r) > HAT_REST;
      if (step.kind === 'stick' && (hat || usedAxes.has(i))) continue;
      if (!best || Math.abs(delta) > best.size)
        best = { size: Math.abs(delta), i, v, r, hat };
    }
    if (step.kind === 'stick') {
      if (!best) return null;
      // Standard sticks read −1 up and +1 right.
      const want = step.toward === 'up' ? -1 : 1;
      return {
        stick: {
          i: best.i,
          sign: Math.sign(best.v - best.r) === want ? 1 : -1,
        },
      };
    }
    const buttons = raw?.buttons ?? [];
    for (let i = 0; i < buttons.length; i += 1)
      if (rawPressed(buttons[i]) && !rest.pressed.has(i))
        return { source: { kind: 'button', i } };
    if (!best) return null;
    if (best.hat) {
      const dirs = hatDirections(best.v);
      return {
        source:
          dirs.length === 1
            ? { kind: 'hat', i: best.i, dir: dirs[0] }
            : { kind: 'hat', i: best.i, value: best.v },
      };
    }
    return {
      source: {
        kind: 'axis',
        i: best.i,
        rest: best.r,
        dir: best.v > best.r ? 1 : -1,
      },
    };
  };

  return {
    /**
     * Feed one raw reading.
     * @returns {{phase: 'settle'|'ask'|'release'|'done', step: object|null,
     *   index: number, total: number, skipInMs: number, recorded: string|null}}
     */
    update(raw, t) {
      let recorded = null;
      if (phase === 'settle') {
        const moving =
          (raw?.buttons ? Array.from(raw.buttons).some(rawPressed) : false) ||
          (rest &&
            Array.from(raw?.axes ?? []).some(
              (v, i) => Math.abs(num(v) - num(rest.axes[i])) > 0.1,
            ));
        if (!rest || moving) {
          rest = { axes: Array.from(raw?.axes ?? [], num), pressed: null };
          lastSeenMoving = t;
        }
        // What is pressed now, not when the axes last settled: the button
        // that opened setup is let go of during this phase.
        rest.pressed = new Set();
        for (let i = 0; i < (raw?.buttons?.length ?? 0); i += 1)
          if (rawPressed(raw.buttons[i])) rest.pressed.add(i);
        // A button that reads pressed at rest would hold setup here for
        // ever: after a few seconds take the controller as it is.
        if (
          t - lastSeenMoving >= SETUP_SETTLE_MS ||
          t - startedAt >= SETUP_SETTLE_GIVE_UP_MS
        ) {
          phase = 'ask';
          since = t;
        }
      } else if (phase === 'ask') {
        const step = SETUP_STEPS[index];
        const found = detect(raw, step);
        if (found) {
          if (found.stick) {
            profile.axes[step.role] = found.stick;
            usedAxes.add(found.stick.i);
            recorded = `axis ${found.stick.i}`;
          } else {
            profile.buttons[step.role] = [found.source];
            recorded =
              found.source.kind === 'button'
                ? `button ${found.source.i}`
                : `${found.source.kind} ${found.source.i}`;
          }
          phase = 'release';
        } else if (step.kind !== 'stick' && t - since >= SETUP_SKIP_MS) {
          // Every pad has two sticks: those steps wait (Esc cancels), so a
          // player still reading the screen does not lose them.
          index += 1;
          since = t;
          recorded = 'skipped';
        }
      } else if (phase === 'release') {
        if (isAtRest(raw)) {
          index += 1;
          since = t;
          phase = 'ask';
        }
      }
      if (phase !== 'settle' && index >= SETUP_STEPS.length) phase = 'done';
      return {
        phase,
        step: SETUP_STEPS[index] ?? null,
        index,
        total: SETUP_STEPS.length,
        skipInMs:
          phase === 'ask' && SETUP_STEPS[index]?.kind !== 'stick'
            ? Math.max(0, SETUP_SKIP_MS - (t - since))
            : 0,
        recorded,
      };
    },
    profile() {
      return cloneProfile(profile);
    },
  };
}

/** A profile read back from storage, or null when it is not usable. */
export function validProfile(p) {
  if (!p || typeof p !== 'object' || p.version !== PROFILE_VERSION) return null;
  if (!Array.isArray(p.axes) || !Array.isArray(p.buttons)) return null;
  const okIndex = (i) => Number.isInteger(i) && i >= 0 && i < 64;
  for (const a of p.axes)
    if (a && (!okIndex(a.i) || (a.sign !== 1 && a.sign !== -1))) return null;
  for (const list of p.buttons) {
    if (list === null) continue;
    if (!Array.isArray(list)) return null;
    for (const s of list) {
      if (!s || !okIndex(s.i)) return null;
      if (!['button', 'axis', 'hat'].includes(s.kind)) return null;
    }
  }
  return p;
}

/** A short line of what the controller is sending, for the setup screen. */
export function describeRaw(raw) {
  const axes = Array.from(raw?.axes ?? [], num)
    .map((v, i) => `${i}:${v.toFixed(2)}`)
    .join(' ');
  const pressed = [];
  Array.from(raw?.buttons ?? []).forEach((b, i) => {
    if (rawPressed(b)) pressed.push(i);
  });
  return `axes ${axes || '—'} · buttons ${pressed.join(',') || '—'}`;
}
