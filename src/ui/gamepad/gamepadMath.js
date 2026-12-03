/**
 * @module ui/gamepad/gamepadMath
 * @description The pure half of game controller support: which controller
 * is plugged in and what its buttons are called, stick dead zones and
 * response curves, motion smoothing, button press/hold tracking, and the
 * camera math the sticks drive (orbit about a ground pivot, panning over the
 * ellipsoid, orbiting a followed target). Nothing here touches the DOM, the
 * Gamepad API or the renderer, so all of it runs under `node --test`.
 *
 * Buttons are read by their position in the W3C "standard" gamepad layout,
 * not by the letter printed on them: the bottom face button is index 0 on a
 * Switch Pro Controller (B), an Xbox pad (A) and a DualSense (Cross) alike.
 * The labels shown to the person come from {@link identifyController}.
 */

const DEG = Math.PI / 180;

/** W3C standard-mapping button indices, named by position. */
export const BUTTON = Object.freeze({
  faceBottom: 0,
  faceRight: 1,
  faceLeft: 2,
  faceTop: 3,
  bumperLeft: 4,
  bumperRight: 5,
  triggerLeft: 6,
  triggerRight: 7,
  select: 8,
  start: 9,
  stickLeft: 10,
  stickRight: 11,
  dpadUp: 12,
  dpadDown: 13,
  dpadLeft: 14,
  dpadRight: 15,
  home: 16,
  capture: 17,
});

/** Printed labels per family, keyed by the positional names in {@link BUTTON}. */
const LABELS = Object.freeze({
  nintendo: Object.freeze({
    faceBottom: 'B',
    faceRight: 'A',
    faceLeft: 'Y',
    faceTop: 'X',
    bumperLeft: 'L',
    bumperRight: 'R',
    triggerLeft: 'ZL',
    triggerRight: 'ZR',
    select: '−',
    start: '+',
    stickLeft: 'L-stick press',
    stickRight: 'R-stick press',
    home: 'HOME',
  }),
  xbox: Object.freeze({
    faceBottom: 'A',
    faceRight: 'B',
    faceLeft: 'X',
    faceTop: 'Y',
    bumperLeft: 'LB',
    bumperRight: 'RB',
    triggerLeft: 'LT',
    triggerRight: 'RT',
    select: 'View',
    start: 'Menu',
    stickLeft: 'LS press',
    stickRight: 'RS press',
    home: 'Xbox',
  }),
  playstation: Object.freeze({
    faceBottom: '✕',
    faceRight: '○',
    faceLeft: '□',
    faceTop: '△',
    bumperLeft: 'L1',
    bumperRight: 'R1',
    triggerLeft: 'L2',
    triggerRight: 'R2',
    select: 'Create',
    start: 'Options',
    stickLeft: 'L3',
    stickRight: 'R3',
    home: 'PS',
  }),
  generic: Object.freeze({
    faceBottom: 'Bottom',
    faceRight: 'Right',
    faceLeft: 'Left',
    faceTop: 'Top',
    bumperLeft: 'LB',
    bumperRight: 'RB',
    triggerLeft: 'LT',
    triggerRight: 'RT',
    select: 'Select',
    start: 'Start',
    stickLeft: 'L-stick press',
    stickRight: 'R-stick press',
    home: 'Home',
  }),
  // A controller whose maker the browser cannot tell (often a third-party
  // Switch-style pad, or a Sony pad in raw mode): both names, by position.
  mixed: Object.freeze({
    faceBottom: 'B / ✕',
    faceRight: 'A / ○',
    faceLeft: 'Y / □',
    faceTop: 'X / △',
    bumperLeft: 'L / L1',
    bumperRight: 'R / R1',
    triggerLeft: 'ZL / L2',
    triggerRight: 'ZR / R2',
    select: '− / Share',
    start: '+ / Options',
    stickLeft: 'L-stick press',
    stickRight: 'R-stick press',
    home: 'HOME / PS',
  }),
});

/** USB vendor ids, lower-case hex, as browsers write them into `Gamepad.id`. */
const VENDORS = Object.freeze({
  '057e': 'nintendo',
  '045e': 'xbox',
  '054c': 'playstation',
});

/**
 * Which controller a `Gamepad.id` names. Chrome writes
 * `Pro Controller (STANDARD GAMEPAD Vendor: 057e Product: 2009)`, Firefox
 * `057e-2009-Pro Controller`, Safari the product name alone.
 * @param {string} id `Gamepad.id`.
 * @param {string} [mapping] `Gamepad.mapping`.
 * @returns {{family: 'nintendo'|'xbox'|'playstation'|'generic',
 *   name: string, standard: boolean, singleJoyCon: boolean,
 *   labels: Readonly<Record<string, string>>}}
 */
export function identifyController(id = '', mapping = 'standard') {
  const text = String(id);
  const lower = text.toLowerCase();
  const vendor =
    lower.match(/vendor:\s*([0-9a-f]{4})/)?.[1] ??
    // Firefox drops leading zeros: "57e-2009-Pro Controller".
    lower.match(/^([0-9a-f]{3,4})-[0-9a-f]{3,4}-/)?.[1]?.padStart(4, '0') ??
    null;
  let family = (vendor && VENDORS[vendor]) || null;
  if (!family) {
    if (/joy-?con|pro controller|nintendo|switch/.test(lower))
      family = 'nintendo';
    else if (/xbox|xinput/.test(lower)) family = 'xbox';
    // Not "Wireless Controller": that is the DualShock 4's name, but many
    // third-party pads report it too, so without Sony's vendor id it says
    // nothing about the layout.
    else if (/dualsense|dualshock|playstation/.test(lower))
      family = 'playstation';
    else family = 'generic';
  }
  // One Joy-Con held sideways has a single stick and its own layout; the
  // pair (Chrome's "Joy-Con L+R") is a full standard controller.
  const singleJoyCon =
    /joy-?con/.test(lower) && !/l\s*\+\s*r|\(l\/r\)|charging grip/.test(lower);
  const name =
    text
      .replace(/\s*\((?:STANDARD GAMEPAD\s*)?Vendor:.*\)\s*$/i, '')
      .replace(/^[0-9a-f]{3,4}-[0-9a-f]{3,4}-/i, '')
      .trim() || 'Controller';
  return {
    family,
    name,
    standard: mapping === 'standard',
    singleJoyCon,
    labels:
      family === 'generic' && mapping !== 'standard'
        ? LABELS.mixed
        : LABELS[family],
  };
}

/**
 * A radial dead zone that rescales what is left, so the stick still reaches
 * full deflection and creeps smoothly from rest instead of jumping.
 * @param {number} x Stick x, −1..1.
 * @param {number} y Stick y, −1..1.
 * @param {number} [inner] Magnitude read as rest (stick drift).
 * @param {number} [outer] Magnitude read as full deflection.
 * @returns {{x: number, y: number}}
 */
export function radialDeadzone(x, y, inner = 0.14, outer = 0.95) {
  const fx = Number.isFinite(x) ? x : 0;
  const fy = Number.isFinite(y) ? y : 0;
  const magnitude = Math.hypot(fx, fy);
  if (magnitude <= inner) return { x: 0, y: 0 };
  const scaled = Math.min(1, (magnitude - inner) / (outer - inner));
  return { x: (fx / magnitude) * scaled, y: (fy / magnitude) * scaled };
}

/**
 * Finer control near the centre and full speed at the edge: a blend of the
 * linear value and its cube. `expo` 0 is linear, 1 is pure cubic.
 * @param {number} v −1..1.
 * @param {number} [expo]
 * @returns {number}
 */
export function responseCurve(v, expo = 0.55) {
  if (!Number.isFinite(v)) return 0;
  const c = Math.max(-1, Math.min(1, v));
  return (1 - expo) * c + expo * c * c * c;
}

/**
 * Frame-rate independent exponential approach: `ratePerS` is the inverse
 * time constant. Snaps to the target once within `epsilon`.
 * @param {number} current
 * @param {number} target
 * @param {number} ratePerS
 * @param {number} dt Seconds.
 * @param {number} [epsilon]
 * @returns {number}
 */
export function smoothToward(current, target, ratePerS, dt, epsilon = 1e-4) {
  if (!(dt > 0)) return current;
  const next = target + (current - target) * Math.exp(-ratePerS * dt);
  return Math.abs(next - target) < epsilon ? target : next;
}

/**
 * Speed presets the D-pad steps through, as multipliers of the base speed.
 */
export const SPEED_LEVELS = Object.freeze([0.35, 0.7, 1, 1.6, 2.6]);
export const DEFAULT_SPEED_LEVEL = 2;

/** Tuning for the sticks and triggers. Rates are at full deflection. */
export const TUNING = Object.freeze({
  /** Pan speed as a fraction of the camera's distance to the pivot, per second. */
  panRangePerS: 0.85,
  /** Distance beyond which panning gets no faster (≈ 30° a second from orbit). */
  panRangeCapM: 4_000_000,
  /** Orbit turn, degrees per second. */
  headingDegPerS: 110,
  /** Tilt, degrees per second. */
  pitchDegPerS: 65,
  /** Zoom: e-folds of distance per second (≈ 5× per second). */
  zoomPerS: 1.6,
  /** How fast motion picks up and lets go (1/s). Lower glides longer. */
  accelPerS: 9,
  releasePerS: 5,
  /** Held left-stick press. */
  boost: 2.5,
  minRangeM: 60,
  maxRangeM: 40_000_000,
});

/**
 * The tilt range allowed at a given distance from the pivot, radians. Close
 * in the camera can look almost to the horizon; from orbit tilting only
 * swings the planet out of frame, so the limit closes toward straight down.
 * @param {number} rangeM
 * @returns {{min: number, max: number}}
 */
export function pitchLimitsForRange(rangeM) {
  // A hair off straight down, so lookAt keeps a heading; at 20,000 km
  // that sets the eye about 350 m off the pivot, not a visible jump.
  const min = -89.999 * DEG;
  const near = 150_000;
  const far = 6_000_000;
  const r = Math.max(1, rangeM);
  if (r <= near) return { min, max: -4 * DEG };
  if (r >= far) return { min, max: -65 * DEG };
  const u = Math.log(r / near) / Math.log(far / near);
  return { min, max: (-4 + (-65 + 4) * u) * DEG };
}

/** Wrap an angle to −π..π. */
export function wrapPi(a) {
  const t = (((a + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  return t - Math.PI;
}

/**
 * East, north and up at geodetic `lon`, `lat` (degrees), as ECEF unit
 * vectors.
 */
export function enuBasis(lonDeg, latDeg) {
  const lon = lonDeg * DEG;
  const lat = latDeg * DEG;
  const cl = Math.cos(lat);
  const sl = Math.sin(lat);
  const co = Math.cos(lon);
  const so = Math.sin(lon);
  return {
    east: { x: -so, y: co, z: 0 },
    north: { x: -sl * co, y: -sl * so, z: cl },
    up: { x: cl * co, y: cl * so, z: sl },
  };
}

/** Horizontal share of the view direction below which the view is "steep" (~78°). */
const STEEP_HORIZONTAL = 0.2;
/** Below this (~1.7° off vertical) a steep view is taken as straight down. */
const NADIR_SNAP = 0.03;

const dot3 = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;

/**
 * The heading and pitch of a view direction in the east-north-up frame at a
 * pivot: what `lookAt(pivot, {heading, pitch, range})` reproduces.
 *
 * Looking steeply down, the direction's sliver of horizontal says little
 * (a pivot a fraction of a degree off flips it right round), so the heading
 * comes from where the top of the screen points: the camera's `up` vector,
 * which is exact there. Without one, `fallbackHeading` is used.
 * @param {{x: number, y: number, z: number}} direction Unit ECEF direction.
 * @param {number} lonDeg Pivot longitude.
 * @param {number} latDeg Pivot latitude.
 * @param {number} fallbackHeading Radians.
 * @param {{x: number, y: number, z: number}} [cameraUp] Unit ECEF up.
 * @returns {{heading: number, pitch: number}}
 */
export function headingPitchAt(
  direction,
  lonDeg,
  latDeg,
  fallbackHeading,
  cameraUp = null,
) {
  const { east, north, up } = enuBasis(lonDeg, latDeg);
  const e = dot3(direction, east);
  const n = dot3(direction, north);
  const u = dot3(direction, up);
  let pitch = Math.asin(Math.max(-1, Math.min(1, u)));
  let heading = fallbackHeading;
  if (Math.hypot(e, n) >= STEEP_HORIZONTAL) heading = Math.atan2(e, n);
  else if (cameraUp && u < 0) {
    const ue = dot3(cameraUp, east);
    const un = dot3(cameraUp, north);
    if (Math.hypot(ue, un) > 1e-6) {
      heading = Math.atan2(ue, un);
      // The sliver also says which side of the pivot the eye is on; with
      // the heading taken from the screen instead, keeping it would swing
      // the eye across. Straight down keeps the eye where it is.
      if (Math.hypot(e, n) < NADIR_SNAP) pitch = -Math.PI / 2;
    }
  }
  return { heading: wrapPi(heading), pitch };
}

/**
 * One frame of orbit, tilt and zoom about a pivot.
 * @param {{heading: number, pitch: number, range: number}} hpr Radians, metres.
 * @param {{turn: number, tilt: number, zoom: number}} rates Smoothed inputs,
 *   −1..1 (zoom > 0 moves in).
 * @param {number} dt Seconds.
 * @param {number} [speed] Speed multiplier.
 * @returns {{heading: number, pitch: number, range: number}}
 */
export function orbitStep(hpr, rates, dt, speed = 1) {
  const heading = wrapPi(
    hpr.heading +
      rates.turn * TUNING.headingDegPerS * DEG * dt * Math.min(speed, 1.6),
  );
  const range = Math.max(
    TUNING.minRangeM,
    Math.min(
      TUNING.maxRangeM,
      hpr.range *
        Math.exp(-rates.zoom * TUNING.zoomPerS * dt * Math.sqrt(speed)),
    ),
  );
  // Zooming out while tilted brings the view down toward the planet, so the
  // globe stays in frame.
  const limits = pitchLimitsForRange(range);
  const tilted =
    hpr.pitch +
    rates.tilt * TUNING.pitchDegPerS * DEG * dt * Math.min(speed, 1.6);
  const pitch = Math.max(limits.min, Math.min(limits.max, tilted));
  return { heading, pitch, range };
}

const EARTH_RADIUS_M = 6_371_008.8;

/**
 * Move a geodetic point `forward` metres along `heading` and `right` metres
 * across it, on a sphere (exact enough at stick speeds, frame by frame).
 * Latitude stays off the poles, longitude wraps.
 * @param {{lon: number, lat: number}} at Degrees.
 * @param {number} heading Radians, clockwise from north.
 * @param {number} forward Metres.
 * @param {number} right Metres.
 * @returns {{lon: number, lat: number}}
 */
export function panStep(at, heading, forward, right) {
  const sh = Math.sin(heading);
  const ch = Math.cos(heading);
  const east = forward * sh + right * ch;
  const north = forward * ch - right * sh;
  const lat = Math.max(
    -85,
    Math.min(85, at.lat + north / EARTH_RADIUS_M / DEG),
  );
  const cosLat = Math.max(0.05, Math.cos(lat * DEG));
  let lon = at.lon + east / (EARTH_RADIUS_M * cosLat) / DEG;
  lon = ((((lon + 180) % 360) + 360) % 360) - 180;
  return { lon, lat };
}

/**
 * Orbit the eye about a followed target: `offset` is the eye in the
 * follow's frame (z up). Turning swings it clockwise seen from above (the
 * view turns right), tilting raises or lowers it, zooming scales it.
 * @param {{x: number, y: number, z: number}} offset
 * @param {{turn: number, tilt: number, zoom: number}} rates −1..1.
 * @param {number} dt Seconds.
 * @param {number} [speed]
 * @returns {{x: number, y: number, z: number}|null} Null for a degenerate offset.
 */
export function orbitFollowOffset(offset, rates, dt, speed = 1) {
  const r = Math.hypot(offset.x, offset.y, offset.z);
  if (!(r > 1e-6)) return null;
  const s = Math.min(speed, 1.6);
  const d = rates.turn * TUNING.headingDegPerS * DEG * dt * s;
  // Clockwise seen from above, in a right-handed x-east y-north frame.
  const x = offset.x * Math.cos(d) + offset.y * Math.sin(d);
  const y = -offset.x * Math.sin(d) + offset.y * Math.cos(d);
  const horizontal = Math.hypot(x, y);
  // Eye elevation above the target's horizon: tilting the view up lowers it.
  let elevation = Math.atan2(offset.z, horizontal);
  elevation -= rates.tilt * TUNING.pitchDegPerS * DEG * dt * s;
  elevation = Math.max(3 * DEG, Math.min(89 * DEG, elevation));
  const nextR = Math.max(
    20,
    Math.min(5_000_000, r * Math.exp(-rates.zoom * TUNING.zoomPerS * dt)),
  );
  const az = horizontal > 1e-9 ? Math.atan2(x, y) : 0;
  const h = nextR * Math.cos(elevation);
  return {
    x: h * Math.sin(az),
    y: h * Math.cos(az),
    z: nextR * Math.sin(elevation),
  };
}

/**
 * The person's intent this frame from a standard-mapped `Gamepad`, before
 * smoothing: dead-zoned and curved sticks, trigger zoom, and the pressed
 * button indices. Stick y is flipped so up is positive.
 * @param {{axes: ArrayLike<number>, buttons: ArrayLike<{pressed: boolean,
 *   value: number}>}} pad
 * @param {{invertY?: boolean}} [options]
 * @returns {{pan: {x: number, y: number}, look: {x: number, y: number},
 *   zoom: number, pressed: Set<number>}}
 */
export function readIntent(pad, { invertY = false } = {}) {
  const axes = pad?.axes ?? [];
  const buttons = pad?.buttons ?? [];
  const left = radialDeadzone(axes[0] ?? 0, axes[1] ?? 0);
  const right = radialDeadzone(axes[2] ?? 0, axes[3] ?? 0);
  const value = (i) => {
    const b = buttons[i];
    if (!b) return 0;
    const v = typeof b === 'object' ? b.value : b;
    return Number.isFinite(v) && v > 0.05 ? v : b.pressed ? 1 : 0;
  };
  const pressed = new Set();
  for (let i = 0; i < buttons.length; i += 1) {
    const b = buttons[i];
    if (typeof b === 'object' ? b.pressed : b > 0.5) pressed.add(i);
  }
  const lookY = responseCurve(-right.y);
  return {
    pan: { x: responseCurve(left.x), y: responseCurve(-left.y) },
    look: { x: responseCurve(right.x), y: invertY ? -lookY : lookY },
    zoom: value(BUTTON.triggerRight) - value(BUTTON.triggerLeft),
    pressed,
  };
}

/** How long a press must last to count as a hold, milliseconds. */
export const HOLD_MS = 650;

/**
 * Turns per-frame pressed sets into taps, holds and releases. A button with
 * a hold action fires `tap` on release only when it was let go before
 * {@link HOLD_MS}, and `hold` once when the threshold passes; a button
 * without one fires `tap` as it goes down, for a snappier feel.
 * @param {{holdable?: Iterable<number>}} [options]
 */
export function createButtonTracker({ holdable = [] } = {}) {
  const canHold = new Set(holdable);
  /** @type {Map<number, {since: number, held: boolean}>} */
  const down = new Map();
  return {
    /**
     * @param {Set<number>} pressed
     * @param {number} now Milliseconds.
     * @returns {{taps: number[], holds: number[], downs: number[], ups: number[]}}
     */
    update(pressed, now) {
      const taps = [];
      const holds = [];
      const downs = [];
      const ups = [];
      for (const index of pressed) {
        const state = down.get(index);
        if (!state) {
          down.set(index, { since: now, held: false });
          downs.push(index);
          if (!canHold.has(index)) taps.push(index);
        } else if (
          canHold.has(index) &&
          !state.held &&
          now - state.since >= HOLD_MS
        ) {
          state.held = true;
          holds.push(index);
        }
      }
      for (const [index, state] of [...down]) {
        if (pressed.has(index)) continue;
        down.delete(index);
        ups.push(index);
        if (canHold.has(index) && !state.held) taps.push(index);
      }
      return { taps, holds, downs, ups };
    },
    isDown(index) {
      return down.has(index);
    },
    reset() {
      down.clear();
    },
  };
}
