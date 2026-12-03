/**
 * @module ui/gamepad/gamepadControls
 * @description Game controller support: a Switch Pro Controller, a Joy-Con
 * pair, an Xbox or PlayStation pad, or any controller the browser exposes in
 * the standard layout, drives the globe through the Gamepad API.
 *
 * - Left stick pans over the ground, right stick orbits and tilts about the
 *   point under the centre of the view, the triggers zoom. Motion eases in
 *   and glides out, with a dead zone for stick drift and finer control near
 *   the centre of the stick.
 * - While a target is tracked the right stick and triggers orbit and zoom
 *   around it; in a ship's bridge view the right stick looks around.
 * - The face, shoulder and D-pad buttons reach the existing actions: select
 *   what is under the reticle, back out (hold to fly home to the globe),
 *   visual styles, HUD, detection, CCTV, Data Layers and hold-to-talk voice.
 * - A reticle marks what Select will pick, a toast names the controller as
 *   it connects, and + / Menu / Options opens a guide labelled for the
 *   controller in hand.
 *
 * It reclaims the camera the way a mouse does (it stops a voice camera
 * motion and cancels a flight), and leaves the camera alone while another
 * owner holds camera input.
 */
import { fromDegrees, rayEllipsoid, toLonLatH } from '../../geo/index.js';
import { canvasOf, findCamera, findQuery } from '../../render/rendererOf.js';
import {
  holdContinuousRender,
  releaseContinuousRender,
} from '../../renderGovernor.js';
import { browserStorage } from '../../browserStorage.js';
import { h, render } from 'vue';
import { t } from '../../i18n/index.js';
import UiButton from '../kit/UiButton.vue';
import { DIRECT_PAD_INDEX, createSwitchHid } from './switchHid.js';
import {
  BUTTON,
  DEFAULT_SPEED_LEVEL,
  SPEED_LEVELS,
  TUNING,
  createButtonTracker,
  headingPitchAt,
  identifyController,
  orbitFollowOffset,
  orbitStep,
  panStep,
  readIntent,
  smoothToward,
} from './gamepadMath.js';
import {
  PROFILE_VERSION,
  applyProfile,
  createSetupSession,
  describeRaw,
  guessProfile,
  validProfile,
} from './gamepadProfile.js';

const STYLE_ORDER = Object.freeze([
  'normal',
  'retro',
  'surveillance',
  'thermal',
  'anime',
  'noir',
]);
const SETTINGS_KEY = 'gev.gamepad.settings';
const RENDER_OWNER = 'gamepad';
/** Seconds between terrain re-picks of the pivot while panning. */
const PIVOT_REFRESH_S = 0.45;
/** Lowest the eye may sit above the pivot's ground, metres. */
const MIN_EYE_ABOVE_PIVOT_M = 35;
/** Pick window for Select, CSS pixels: forgiving, since a plane is small. */
const SELECT_WINDOW_PX = 44;
const RETICLE_IDLE_MS = 3500;
/** Above this eye height the pivot comes from the ellipsoid, not depth. */
const DEPTH_PICK_MAX_HEIGHT_M = 60_000;
/** Eye movement, as a share of range, that means another owner moved it. */
const TAKEOVER_SHARE = 0.02;

/** Buttons whose long press does something different from a tap. */
const HOLDABLE = [BUTTON.faceBottom];

function loadSettings() {
  try {
    const raw = browserStorage()?.getItem(SETTINGS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    const level = Number(parsed.speedLevel);
    return {
      invertY: parsed.invertY === true,
      speedLevel:
        Number.isInteger(level) && level >= 0 && level < SPEED_LEVELS.length
          ? level
          : DEFAULT_SPEED_LEVEL,
    };
  } catch {
    return { invertY: false, speedLevel: DEFAULT_SPEED_LEVEL };
  }
}

function saveSettings(settings) {
  try {
    browserStorage()?.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* private mode or quota: settings last for this page only */
  }
}

const PROFILES_KEY = 'gev.gamepad.profiles';

/** Learned layouts, per `Gamepad.id`. */
function loadProfiles() {
  try {
    const raw = browserStorage()?.getItem(PROFILES_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveProfile(id, profile) {
  try {
    const all = loadProfiles();
    all[id] = profile;
    browserStorage()?.setItem(PROFILES_KEY, JSON.stringify(all));
  } catch {
    /* kept for this page only */
  }
}

/** `?gamepad-setup` in the address asks for setup on the next controller. */
function setupRequestedByUrl(windowRef) {
  try {
    return new URLSearchParams(windowRef.location?.search ?? '').has(
      'gamepad-setup',
    );
  } catch {
    return false;
  }
}

const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const len = (v) => Math.hypot(v.x, v.y, v.z);

/**
 * Bind game controller input to the globe.
 * @param {object} options
 * @param {object} options.viewer The scene object.
 * @param {object} options.actions Existing application operations:
 *   `setStyle(style)`, `readStyle()`, `toggleHud()`, `cycleDetection()`,
 *   `toggleCctv()`, `toggleLayers()`, `resetGlobe()`, `readCockpit()`,
 *   `noteManualInput(reason)` (reclaims the camera from a voice motion).
 * @param {Document} [options.documentRef]
 * @param {Window} [options.windowRef]
 * @returns {{destroy: Function, readState: Function}}
 */
export function createGamepadControls({
  viewer,
  actions,
  documentRef = globalThis.document,
  windowRef = globalThis.window,
}) {
  const nav = windowRef?.navigator;
  if (!documentRef || !windowRef || typeof nav?.getGamepads !== 'function')
    return { destroy() {}, readState: () => null };

  const settings = loadSettings();
  const tracker = createButtonTracker({ holdable: HOLDABLE });
  const motion = { panX: 0, panY: 0, turn: 0, tilt: 0, zoom: 0 };
  let padIndex = null;
  let controller = null;
  let frame = 0;
  let lastFrameMs = 0;
  let destroyed = false;
  let gestureActive = false;
  let renderHeld = false;
  let talkHeld = false;
  let boost = false;
  let lastActivityMs = 0;
  let followHintShown = false;
  let cockpitLook = { yaw: 0, pitch: 0 };
  /** Orbit state carried across frames of one gesture. */
  let orbit = null;
  /** Raw-to-standard translation for a controller the browser does not map. */
  let profile = null;
  /** The setup session under way, if any. */
  let setup = null;
  /** Controllers whose automatic setup was cancelled on this page. */
  const setupDeclined = new Set();
  let setupRequested = setupRequestedByUrl(windowRef);

  // ── On-screen surfaces ─────────────────────────────────────────────
  const root = documentRef.createElement('div');
  root.className = 'gamepad-ui';
  root.setAttribute('data-gamepad-ui', '');
  const reticle = documentRef.createElement('div');
  reticle.className = 'gamepad-reticle';
  reticle.setAttribute('aria-hidden', 'true');
  const toast = documentRef.createElement('div');
  toast.className = 'gamepad-toast';
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');
  const guide = documentRef.createElement('section');
  guide.className = 'gamepad-guide';
  guide.hidden = true;
  guide.setAttribute('role', 'dialog');
  guide.title = t('Click to close');
  guide.setAttribute('aria-label', t('Controller guide'));
  guide.setAttribute('data-owns-escape', '');
  const setupPanel = documentRef.createElement('section');
  setupPanel.className = 'gamepad-guide gamepad-setup';
  setupPanel.hidden = true;
  setupPanel.setAttribute('role', 'dialog');
  setupPanel.setAttribute('aria-live', 'polite');
  setupPanel.setAttribute('aria-label', t('Controller setup'));
  setupPanel.setAttribute('data-owns-escape', '');
  const setupBody = documentRef.createElement('div');
  // Kept across redraws of the body, so a click on its button is not lost.
  const directRow = documentRef.createElement('div');
  directRow.className = 'gamepad-setup__direct';
  setupPanel.append(setupBody, directRow);
  root.append(reticle, toast, guide, setupPanel);
  guide.addEventListener('click', () => setGuideOpen(false));
  const onGuideKey = (event) => {
    if (event.key !== 'Escape') return;
    if (setup) {
      event.preventDefault();
      event.stopImmediatePropagation();
      cancelSetup();
      return;
    }
    if (guide.hidden) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    setGuideOpen(false);
  };
  documentRef.addEventListener('keydown', onGuideKey, true);
  documentRef.body.append(root);

  let toastTimer = 0;
  function showToast(text, ms = 2600) {
    toast.textContent = text;
    toast.classList.add('is-visible');
    windowRef.clearTimeout(toastTimer);
    toastTimer = windowRef.setTimeout(
      () => toast.classList.remove('is-visible'),
      ms,
    );
  }

  function renderGuide() {
    const L = controller?.labels ?? identifyController('').labels;
    const rows = [
      [t('Left stick'), t('Pan over the ground')],
      [t('Right stick'), t('Orbit and tilt (look around in a bridge view)')],
      [`${L.triggerLeft} / ${L.triggerRight}`, t('Zoom out / in')],
      [L.stickLeft, t('Hold for boost')],
      [L.stickRight, t('North up, straight down')],
      [L.faceRight, t('Select what is under the reticle')],
      [
        L.faceBottom,
        t('Back: clear selection, leave Cockpit (hold: fly home to the globe)'),
      ],
      [L.faceLeft, t('HUD on or off')],
      [L.faceTop, t('Cycle detection boxes')],
      [`${L.bumperLeft} / ${L.bumperRight}`, t('Previous / next visual style')],
      [t('D-pad up'), t('Hold to talk (voice)')],
      [t('D-pad down'), t('CCTV on or off')],
      [t('D-pad left / right'), t('Slower / faster')],
      [L.select, t('Data Layers panel')],
      [L.start, t('This guide')],
      [L.home, t('Fly home to the globe')],
      [
        t('{button} in this guide', { button: L.select }),
        t('Set up the buttons again (if they seem mixed up)'),
      ],
    ];
    guide.replaceChildren();
    const header = documentRef.createElement('header');
    const title = documentRef.createElement('h2');
    title.textContent = controller?.name ?? t('Controller');
    const hint = documentRef.createElement('span');
    hint.className = 'gamepad-guide__hint';
    hint.textContent = t('{start} or {back} to close', {
      start: L.start,
      back: L.faceBottom,
    });
    header.append(title, hint);
    const table = documentRef.createElement('dl');
    for (const [key, what] of rows) {
      const dt = documentRef.createElement('dt');
      dt.textContent = key;
      const dd = documentRef.createElement('dd');
      dd.textContent = what;
      table.append(dt, dd);
    }
    // Set from the controller while the guide is open: no mouse needed.
    const prefs = documentRef.createElement('div');
    prefs.className = 'gamepad-guide__prefs';
    const invert = documentRef.createElement('span');
    invert.textContent = settings.invertY
      ? t('{button}: invert tilt (on)', { button: L.faceLeft })
      : t('{button}: invert tilt (off)', { button: L.faceLeft });
    const speed = documentRef.createElement('span');
    speed.textContent = t('D-pad ◀ ▶: speed {level} of {count}', {
      level: settings.speedLevel + 1,
      count: SPEED_LEVELS.length,
    });
    prefs.append(invert, speed);
    guide.append(header, table, prefs);
  }

  function setGuideOpen(open) {
    if (open) renderGuide();
    guide.hidden = !open;
  }

  function noteActivity(now) {
    lastActivityMs = now;
    if (!reticle.classList.contains('is-active'))
      reticle.classList.add('is-active');
  }

  // ── Controller discovery ───────────────────────────────────────────
  function pads() {
    const directPad = direct.pad();
    if (directPad) return [directPad];
    try {
      return Array.from(nav.getGamepads() ?? []).filter(Boolean);
    } catch {
      return [];
    }
  }

  function adopt(pad, { announce = true } = {}) {
    padIndex = pad.index;
    controller = identifyController(pad.id, pad.mapping);
    tracker.reset();
    cancelSetup({ quiet: true, declined: false });
    // A layout learned for this controller wins; a controller the browser
    // does not map gets a best guess until it is set up.
    const learned = validProfile(loadProfiles()[pad.id]);
    profile =
      learned ?? (pad.mapping === 'standard' ? null : guessProfile(pad));
    if (
      setupRequested ||
      (!learned &&
        pad.mapping !== 'standard' &&
        !controller.singleJoyCon &&
        !setupDeclined.has(pad.id))
    ) {
      setupRequested = false;
      startSetup(pad);
      return;
    }
    if (!announce) return;
    if (pad.index === DIRECT_PAD_INDEX) {
      showToast(
        t(
          '{name} connected directly. Sticks ready. Press {start} for the controls.',
          {
            name: controller.name,
            start: controller.labels.start,
          },
        ),
        4800,
      );
    } else if (controller.singleJoyCon) {
      showToast(
        t(
          'One Joy-Con found. Pair both Joy-Cons (or use a Pro Controller) for full controls.',
        ),
        5200,
      );
    } else if (learned) {
      showToast(
        t(
          '{name} connected, with the buttons you set up. Press {start} for the controls.',
          {
            name: controller.name,
            start: controller.labels.start,
          },
        ),
        4200,
      );
    } else {
      const L = controller.labels;
      showToast(
        t('{name} connected. Press {start} for the controls.', {
          name: controller.name,
          start: L.start,
        }),
        4200,
      );
    }
  }

  function currentPad() {
    const list = pads();
    if (!list.length) return null;
    const same = list.find(
      (p) => p.index === padIndex && p.connected !== false,
    );
    if (same) return same;
    // A new controller, or the one we had went away: take the first one.
    adopt(list[0], {
      announce: padIndex === null || list[0].index === DIRECT_PAD_INDEX,
    });
    return list[0];
  }

  // ── Direct connection (WebHID) for Switch-style pads ──────────────
  // Over Bluetooth, many Switch-style pads send their sticks only once a
  // Switch asks for full reports. The browser never asks; this does.
  const direct = createSwitchHid({
    navigatorRef: nav,
    windowRef,
    onChange: onDirectChange,
  });

  function onDirectChange() {
    if (destroyed) return;
    renderDirectRow();
    // The loop stops with no controller; a direct one starting (or coming
    // back after going quiet) restarts it.
    if (direct.status() === 'live') start();
  }

  function directMessage() {
    if (!direct.supported)
      return t(
        'Sticks not moving? Open this page in Chrome or Edge to connect the controller directly.',
      );
    switch (direct.status()) {
      case 'choosing':
        return t('Pick your controller in the list the browser shows.');
      case 'connecting':
        return t('Connecting to {name}…', {
          name: direct.deviceName() || t('Controller'),
        });
      case 'live':
        return t('Connected directly.');
      case 'silent':
        return t(
          'Connected, but it did not switch on its sticks ({detail}). Last report: {report}. Turn the controller off and on, then try again.',
          { detail: direct.detail(), report: direct.lastReport() || '—' },
        );
      case 'failed':
        return t('Could not connect: {detail}', { detail: direct.detail() });
      default:
        return t(
          'Sticks not moving? Many Switch-style controllers send them only after a direct connection.',
        );
    }
  }

  function renderDirectRow() {
    const busy = ['choosing', 'connecting'].includes(direct.status());
    render(
      h('div', { class: 'gamepad-setup__direct-inner' }, [
        h('p', { class: 'gamepad-setup__hint' }, directMessage()),
        direct.supported && direct.status() !== 'live'
          ? h(
              UiButton,
              {
                variant: 'primary',
                disabled: busy,
                'data-gamepad-direct': '',
                onClick: () => {
                  void direct.connect();
                },
              },
              () => t('Connect controller directly'),
            )
          : null,
      ]),
      directRow,
    );
  }

  // ── Setup for controllers the browser does not map ────────────────
  const STEP_TEXT = {
    'left-up': () => t('Push the LEFT stick UP'),
    'left-right': () => t('Push the LEFT stick RIGHT'),
    'right-up': () => t('Push the RIGHT stick UP'),
    'right-right': () => t('Push the RIGHT stick RIGHT'),
    select: () => t('Press A (○ on PlayStation): select'),
    back: () => t('Press B (✕ on PlayStation): back'),
    'zoom-in': () => t('Press ZR (R2): zoom in'),
    'zoom-out': () => t('Press ZL (L2): zoom out'),
    'style-next': () => t('Press R (R1): next style'),
    'style-prev': () => t('Press L (L1): previous style'),
    guide: () => t('Press + (Options): controls guide'),
    hud: () => t('Press Y (□): HUD on or off'),
    detection: () => t('Press X (△): detection boxes'),
    'dpad-up': () => t('Press D-pad UP: hold to talk'),
    'dpad-down': () => t('Press D-pad DOWN: CCTV'),
    'dpad-left': () => t('Press D-pad LEFT: slower'),
    'dpad-right': () => t('Press D-pad RIGHT: faster'),
    layers: () => t('Press − (Share): Data Layers'),
    'stick-left-press': () => t('Press the LEFT stick in: boost'),
    'stick-right-press': () => t('Press the RIGHT stick in: north up'),
    home: () => t('Press HOME (PS): fly home'),
  };

  function startSetup(pad) {
    setGuideOpen(false);
    setTalk(false);
    endGesture();
    for (const k of Object.keys(motion)) motion[k] = 0;
    const base =
      profile ??
      (pad.mapping === 'standard' ? identityProfile(pad) : guessProfile(pad));
    setup = {
      id: pad.id,
      session: createSetupSession(base, performance.now()),
    };
    setupPanel.hidden = false;
    renderDirectRow();
    renderSetup({ phase: 'settle', index: 0, total: 0, skipInMs: 0 }, pad);
  }

  /** The standard layout as a profile, for setting up a mapped controller. */
  function identityProfile(pad) {
    const axes = [0, 1, 2, 3].map((i) => ({ i, sign: 1 }));
    const buttons = Array.from({ length: 18 }, (_, i) =>
      i < (pad.buttons?.length ?? 0) ? [{ kind: 'button', i }] : null,
    );
    return { version: PROFILE_VERSION, learned: false, axes, buttons };
  }

  function cancelSetup({ quiet = false, declined = true } = {}) {
    if (!setup) return;
    if (declined) setupDeclined.add(setup.id);
    setup = null;
    setupPanel.hidden = true;
    tracker.reset();
    if (!quiet)
      showToast(
        t(
          'Setup cancelled. Open the guide ({start}) and press {select} to try again.',
          {
            start: controller?.labels.start ?? '+',
            select: controller?.labels.select ?? '−',
          },
        ),
        5200,
      );
  }

  function renderSetup(state, raw) {
    setupBody.replaceChildren();
    const header = documentRef.createElement('header');
    const title = documentRef.createElement('h2');
    title.textContent = t('Set up {name}', {
      name: controller?.name ?? t('Controller'),
    });
    const progress = documentRef.createElement('span');
    progress.className = 'gamepad-guide__hint';
    progress.textContent =
      state.phase === 'settle'
        ? ''
        : t('Step {n} of {total}', {
            n: Math.min(state.index + 1, state.total),
            total: state.total,
          });
    header.append(title, progress);
    const prompt = documentRef.createElement('p');
    prompt.className = 'gamepad-setup__prompt';
    if (state.phase === 'settle')
      prompt.textContent = t('Let go of every button and stick…');
    else if (state.phase === 'release')
      prompt.textContent = t('Got it. Let go…');
    else prompt.textContent = STEP_TEXT[state.step?.id]?.() ?? '';
    const hint = documentRef.createElement('p');
    hint.className = 'gamepad-setup__hint';
    hint.textContent =
      state.phase === 'ask' && state.skipInMs > 0
        ? t('No such button? Wait {s} s to skip it. Esc cancels setup.', {
            s: Math.ceil(state.skipInMs / 1000),
          })
        : t('Esc cancels setup.');
    // What the controller is sending: also what to read out when asking for help.
    const live = documentRef.createElement('p');
    live.className = 'gamepad-setup__live';
    live.textContent = `${raw?.id ?? ''} — ${describeRaw(raw)}`;
    setupBody.append(header, prompt, hint, live);
  }

  let lastSetupRender = '';
  function runSetup(raw, now) {
    const state = setup.session.update(raw, now);
    if (state.phase === 'done') {
      profile = setup.session.profile();
      saveProfile(setup.id, profile);
      setup = null;
      setupPanel.hidden = true;
      tracker.reset();
      showToast(
        t('All set. Press {start} for the controls.', {
          start: controller?.labels.start ?? '+',
        }),
        4200,
      );
      return;
    }
    // Redraw only when something shown changed.
    const key = `${state.phase}|${state.index}|${Math.ceil(state.skipInMs / 1000)}|${describeRaw(raw)}`;
    if (key !== lastSetupRender) {
      lastSetupRender = key;
      renderSetup(state, raw);
    }
  }

  // ── Actions ────────────────────────────────────────────────────────
  function key(name, type = 'keydown', code = undefined) {
    const target = documentRef.activeElement ?? documentRef.body;
    target.dispatchEvent(
      new windowRef.KeyboardEvent(type, {
        key: name,
        code: code ?? name,
        bubbles: true,
        cancelable: true,
      }),
    );
  }

  function setTalk(held) {
    if (held === talkHeld) return;
    talkHeld = held;
    // Voice's hold-Space gesture, so its delay, barge-in and release logic
    // all apply unchanged.
    const target = documentRef.body;
    target.dispatchEvent(
      new windowRef.KeyboardEvent(held ? 'keydown' : 'keyup', {
        key: ' ',
        code: 'Space',
        bubbles: true,
        cancelable: true,
      }),
    );
  }

  function stepStyle(direction) {
    const current = actions.readStyle?.() ?? 'normal';
    const at = Math.max(0, STYLE_ORDER.indexOf(current));
    const next =
      STYLE_ORDER[(at + direction + STYLE_ORDER.length) % STYLE_ORDER.length];
    actions.setStyle?.(next);
    showToast(t('Style: {style}', { style: next.toUpperCase() }), 1400);
  }

  function stepSpeed(direction) {
    settings.speedLevel = Math.max(
      0,
      Math.min(SPEED_LEVELS.length - 1, settings.speedLevel + direction),
    );
    saveSettings(settings);
    showToast(
      t('Speed {level} of {count}', {
        level: settings.speedLevel + 1,
        count: SPEED_LEVELS.length,
      }),
      1200,
    );
    if (!guide.hidden) renderGuide();
  }

  function rumble(pad, strength = 0.35, ms = 60) {
    try {
      pad?.vibrationActuator?.playEffect?.('dual-rumble', {
        duration: ms,
        strongMagnitude: strength,
        weakMagnitude: strength,
      });
    } catch {
      /* no rumble on this controller or browser */
    }
  }

  function selectAtReticle(pad) {
    const canvas = canvasOf(viewer);
    const query = findQuery(viewer);
    if (!canvas || !query) return;
    const rect = canvas.getBoundingClientRect();
    const x = rect.width / 2;
    const y = rect.height / 2;
    // A wide window finds a small aircraft near the reticle; the click then
    // lands on it exactly, so selection runs its normal path.
    let at = { x, y };
    try {
      const hit = query.pick(x, y, {
        width: SELECT_WINDOW_PX,
        height: SELECT_WINDOW_PX,
        purpose: 'select',
      });
      const screen =
        hit && !hit.surface && hit.position
          ? query.project(hit.position)
          : null;
      if (screen && Number.isFinite(screen.x) && Number.isFinite(screen.y))
        at = screen;
    } catch {
      /* fall back to the centre */
    }
    const clientX = rect.left + at.x;
    const clientY = rect.top + at.y;
    const common = {
      clientX,
      clientY,
      screenX: clientX,
      screenY: clientY,
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 7311,
      pointerType: 'mouse',
      isPrimary: true,
    };
    const PointerEventCtor = windowRef.PointerEvent ?? windowRef.MouseEvent;
    canvas.dispatchEvent(
      new PointerEventCtor('pointerdown', { ...common, buttons: 1 }),
    );
    canvas.dispatchEvent(
      new PointerEventCtor('pointerup', { ...common, buttons: 0 }),
    );
    reticle.classList.remove('is-pulse');
    // Restart the pulse animation.
    void reticle.offsetWidth;
    reticle.classList.add('is-pulse');
    rumble(pad);
  }

  function northUp() {
    const camera = findCamera(viewer);
    if (!camera) return;
    actions.noteManualInput?.('gamepad');
    orbit = null;
    try {
      if (camera.followed) {
        const off = camera.followOffset.get();
        if (off) {
          const r = len(off);
          camera.followOffset.set({ x: 0, y: -r * 0.0175, z: r * 0.9998 });
        }
        return;
      }
      camera.setView({
        orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
      });
    } catch {
      /* camera busy */
    }
  }

  function handleButtons(pad, now, pressed) {
    const { taps, holds, downs, ups } = tracker.update(pressed, now);
    if (downs.length || ups.length) noteActivity(now);
    for (const index of downs) {
      if (index === BUTTON.dpadUp) setTalk(true);
      if (index === BUTTON.stickLeft) boost = true;
    }
    for (const index of ups) {
      if (index === BUTTON.dpadUp) setTalk(false);
      if (index === BUTTON.stickLeft) boost = false;
    }
    for (const index of holds) {
      if (index === BUTTON.faceBottom) {
        setGuideOpen(false);
        orbit = null;
        actions.resetGlobe?.();
        showToast(t('Flying home to the globe'), 1600);
        rumble(pad, 0.5, 90);
      }
    }
    for (const index of taps) {
      // While the guide is open it takes the buttons: Back and Start close
      // it, the left face button inverts tilt, the D-pad sets the speed.
      if (!guide.hidden) {
        if (index === BUTTON.faceBottom || index === BUTTON.start)
          setGuideOpen(false);
        else if (index === BUTTON.faceLeft) {
          settings.invertY = !settings.invertY;
          saveSettings(settings);
          renderGuide();
        } else if (index === BUTTON.dpadLeft) stepSpeed(-1);
        else if (index === BUTTON.dpadRight) stepSpeed(1);
        else if (index === BUTTON.select) startSetup(pad);
        continue;
      }
      switch (index) {
        case BUTTON.faceRight:
          selectAtReticle(pad);
          break;
        case BUTTON.faceBottom:
          key('Escape');
          break;
        case BUTTON.faceLeft:
          actions.toggleHud?.();
          break;
        case BUTTON.faceTop:
          actions.cycleDetection?.();
          break;
        case BUTTON.bumperLeft:
          stepStyle(-1);
          break;
        case BUTTON.bumperRight:
          stepStyle(1);
          break;
        case BUTTON.dpadDown:
          actions.toggleCctv?.();
          break;
        case BUTTON.dpadLeft:
          stepSpeed(-1);
          break;
        case BUTTON.dpadRight:
          stepSpeed(1);
          break;
        case BUTTON.select:
          actions.toggleLayers?.();
          break;
        case BUTTON.start:
          setGuideOpen(true);
          break;
        case BUTTON.stickRight:
          northUp();
          break;
        case BUTTON.home:
          orbit = null;
          actions.resetGlobe?.();
          showToast(t('Flying home to the globe'), 1600);
          break;
        default:
          break;
      }
    }
  }

  // ── Camera ─────────────────────────────────────────────────────────
  function claimCamera(camera) {
    if (gestureActive) return;
    gestureActive = true;
    actions.noteManualInput?.('gamepad');
    try {
      if (camera.flying) camera.cancelFlight();
    } catch {
      /* no flight */
    }
    if (!renderHeld) {
      holdContinuousRender(RENDER_OWNER);
      renderHeld = true;
    }
  }

  function endGesture() {
    gestureActive = false;
    orbit = null;
    cockpitLook = { yaw: 0, pitch: 0 };
    if (renderHeld) {
      releaseContinuousRender(RENDER_OWNER);
      renderHeld = false;
    }
  }

  /**
   * The ground the camera looks at: where its line of sight meets the
   * ellipsoid, refined against terrain and 3D tiles close in. The line of
   * sight, not the middle of the canvas: the view's frustum can be off
   * centre, and lookAt puts the pivot on the line of sight.
   */
  function pickPivot(pose) {
    const ellipsoid = rayEllipsoid({
      origin: pose.position,
      direction: pose.direction,
    });
    if (!ellipsoid) return null;
    let ecef = ellipsoid;
    // The depth buffer follows terrain and 3D tiles, but from high up its
    // precision is poor (a fraction of a degree off from orbit), so it is
    // read only near the ground, and only when it agrees with the ellipsoid.
    const query = findQuery(viewer);
    if (pose.height < DEPTH_PICK_MAX_HEIGHT_M && query) {
      try {
        const screen = query.project(ellipsoid);
        const depth =
          screen && Number.isFinite(screen.x)
            ? query.pickPosition(screen.x, screen.y)
            : null;
        if (
          depth &&
          len(sub(depth, ellipsoid)) < Math.max(3000, pose.height * 4)
        )
          ecef = depth;
      } catch {
        /* ellipsoid it is */
      }
    }
    const geo = toLonLatH(ecef);
    if (!geo || !Number.isFinite(geo.lon)) return null;
    // A depth read can land on the sky's far plane or deep underground.
    const height = Math.max(-500, Math.min(9000, geo.height || 0));
    return { lon: geo.lon, lat: geo.lat, height };
  }

  function beginOrbit(camera, pose) {
    const pivot = pickPivot(pose);
    if (!pivot) return null;
    const pivotEcef = fromDegrees(pivot.lon, pivot.lat, pivot.height);
    const range = len(sub(pose.position, pivotEcef));
    if (!(range > 1)) return null;
    const { heading, pitch } = headingPitchAt(
      pose.direction,
      pivot.lon,
      pivot.lat,
      pose.heading,
      pose.up,
    );
    return { pivot, heading, pitch, range, refreshS: 0, placed: null };
  }

  function placeOrbit(camera) {
    const { pivot } = orbit;
    // Keep the eye above the ground it orbits.
    const minPitch = -Math.asin(
      Math.min(1, MIN_EYE_ABOVE_PIVOT_M / Math.max(1, orbit.range)),
    );
    if (orbit.pitch > minPitch) orbit.pitch = minPitch;
    const target = fromDegrees(pivot.lon, pivot.lat, pivot.height);
    camera.lookAt(target, {
      heading: orbit.heading,
      pitch: orbit.pitch,
      range: orbit.range,
    });
    camera.release();
    orbit.placed = camera.pose().position;
  }

  function moveFree(camera, rates, dt, speed) {
    const pose = camera.pose();
    // Someone else moved the camera since our last frame (a mouse drag, a
    // flight): start over from it. The renderer's own settling of the eye
    // (a few metres a frame) is not a takeover: re-picking the pivot for it
    // would creep the view.
    if (
      orbit?.placed &&
      len(sub(pose.position, orbit.placed)) >
        Math.max(25, orbit.range * TAKEOVER_SHARE)
    )
      orbit = null;
    if (!orbit) orbit = beginOrbit(camera, pose);
    if (!orbit) {
      moveInPlace(camera, pose, rates, dt, speed);
      return;
    }
    const panning = rates.panX !== 0 || rates.panY !== 0;
    if (panning) {
      // From orbit the ground in view stops growing with distance, so pan
      // speed stops growing too.
      const metresPerS =
        Math.min(orbit.range, TUNING.panRangeCapM) *
        TUNING.panRangePerS *
        speed;
      orbit.pivot = {
        ...orbit.pivot,
        ...panStep(
          orbit.pivot,
          orbit.heading,
          rates.panY * metresPerS * dt,
          rates.panX * metresPerS * dt,
        ),
      };
      // Follow the terrain under the pivot as it travels.
      orbit.refreshS += dt;
      if (orbit.refreshS >= PIVOT_REFRESH_S) {
        orbit.refreshS = 0;
        const ground = pickPivot(camera.pose());
        if (ground) orbit.pivot.height = ground.height;
      }
    }
    const next = orbitStep(
      orbit,
      { turn: rates.turn, tilt: rates.tilt, zoom: rates.zoom },
      dt,
      speed,
    );
    Object.assign(orbit, next);
    placeOrbit(camera);
  }

  /** Nothing but sky under the centre: turn and travel in place. */
  function moveInPlace(camera, pose, rates, dt, speed) {
    const DEG = Math.PI / 180;
    const heading =
      pose.heading + rates.turn * TUNING.headingDegPerS * DEG * dt;
    const pitch = Math.max(
      -Math.PI / 2,
      Math.min(0, pose.pitch + rates.tilt * TUNING.pitchDegPerS * DEG * dt),
    );
    const metresPerS =
      Math.min(Math.max(50, pose.height), TUNING.panRangeCapM) * 0.6 * speed;
    const at = panStep(
      pose,
      pose.heading,
      rates.panY * metresPerS * dt,
      rates.panX * metresPerS * dt,
    );
    const height = Math.max(
      50,
      Math.min(
        TUNING.maxRangeM,
        pose.height * Math.exp(-rates.zoom * TUNING.zoomPerS * dt),
      ),
    );
    camera.setView({
      destination: { lon: at.lon, lat: at.lat, height },
      orientation: { heading, pitch, roll: 0 },
    });
  }

  function moveFollowed(camera, rates, dt, speed) {
    if (!camera.followFramed) return;
    const off = camera.followOffset.get();
    if (!off) return;
    const next = orbitFollowOffset(
      off,
      { turn: rates.turn, tilt: rates.tilt, zoom: rates.zoom },
      dt,
      speed,
    );
    if (next) camera.followOffset.set(next);
    if ((rates.panX || rates.panY) && !followHintShown) {
      followHintShown = true;
      const L = controller?.labels;
      showToast(
        t(
          'Tracking: the right stick orbits the target. Press {back} to stop tracking and move freely.',
          {
            back: L?.faceBottom ?? 'B',
          },
        ),
        4200,
      );
    }
  }

  /** A bridge view looks around in steps; accumulate the stick into them. */
  function moveCockpit(cockpit, rates, dt) {
    if (!cockpit.looksAround) return;
    cockpitLook.yaw += rates.turn * 90 * dt;
    cockpitLook.pitch += rates.tilt * 55 * dt;
    for (const axis of ['yaw', 'pitch']) {
      const amount = cockpitLook[axis];
      if (Math.abs(amount) < 1.5) continue;
      cockpit.turnLook({
        axis,
        sign: Math.sign(amount),
        stepDeg: Math.abs(amount),
      });
      cockpitLook[axis] = 0;
    }
  }

  function driveCamera(rates, dt) {
    const camera = findCamera(viewer);
    if (!camera) return;
    const speed =
      SPEED_LEVELS[settings.speedLevel] * (boost ? TUNING.boost : 1);
    const cockpit = actions.readCockpit?.();
    if (cockpit?.active) {
      moveCockpit(cockpit, rates, dt);
      return;
    }
    claimCamera(camera);
    // Another owner (a tool's drag, a camera hold) has the camera.
    if (camera.controls && camera.controls.enabled === false) return;
    try {
      if (camera.followed) moveFollowed(camera, rates, dt, speed);
      else moveFree(camera, rates, dt, speed);
    } catch (error) {
      orbit = null;
      console.warn('Controller camera step failed', error);
    }
  }

  // ── Loop ───────────────────────────────────────────────────────────
  function tick(now) {
    frame = 0;
    if (destroyed) return;
    const dt = lastFrameMs ? Math.min(0.1, (now - lastFrameMs) / 1000) : 0;
    lastFrameMs = now;
    const pad = currentPad();
    if (!pad) {
      endGesture();
      setTalk(false);
      return; // gamepadconnected restarts the loop
    }
    if (setup) {
      if (documentRef.visibilityState !== 'hidden') runSetup(pad, now);
      frame = windowRef.requestAnimationFrame(tick);
      return;
    }
    if (documentRef.visibilityState !== 'hidden') {
      const intent = readIntent(
        profile ? applyProfile(pad, profile) : pad,
        settings,
      );
      handleButtons(pad, now, intent.pressed);
      const guideOpen = !guide.hidden;
      const target = guideOpen
        ? { panX: 0, panY: 0, turn: 0, tilt: 0, zoom: 0 }
        : {
            panX: intent.pan.x,
            panY: intent.pan.y,
            turn: intent.look.x,
            tilt: intent.look.y,
            zoom: Math.max(-1, Math.min(1, intent.zoom)),
          };
      let moving = false;
      for (const k of Object.keys(motion)) {
        const rising = Math.abs(target[k]) > Math.abs(motion[k]);
        motion[k] = smoothToward(
          motion[k],
          target[k],
          rising ? TUNING.accelPerS : TUNING.releasePerS,
          dt,
          0.004,
        );
        if (motion[k] !== 0) moving = true;
        if (target[k] !== 0) noteActivity(now);
      }
      if (moving && dt > 0) driveCamera(motion, dt);
      else if (gestureActive) endGesture();
    }
    if (lastActivityMs && now - lastActivityMs > RETICLE_IDLE_MS) {
      reticle.classList.remove('is-active');
      lastActivityMs = 0;
    }
    frame = windowRef.requestAnimationFrame(tick);
  }

  function start() {
    if (frame || destroyed) return;
    lastFrameMs = 0;
    frame = windowRef.requestAnimationFrame(tick);
  }

  const onConnected = (event) => {
    if (padIndex === null || !pads().some((p) => p.index === padIndex))
      adopt(event.gamepad);
    start();
  };
  const onDisconnected = (event) => {
    if (event.gamepad?.index !== padIndex) return;
    const name = controller?.name ?? t('Controller');
    padIndex = null;
    controller = null;
    setTalk(false);
    endGesture();
    setGuideOpen(false);
    if (setup) {
      setup = null;
      setupPanel.hidden = true;
    }
    profile = null;
    reticle.classList.remove('is-active');
    showToast(t('{name} disconnected', { name }), 2400);
    const next = pads()[0];
    if (next) adopt(next);
  };
  const onBlur = () => setTalk(false);

  windowRef.addEventListener('gamepadconnected', onConnected);
  windowRef.addEventListener('gamepaddisconnected', onDisconnected);
  windowRef.addEventListener('blur', onBlur);
  // A controller already exposed (a reload with it awake) needs no event.
  const initial = pads()[0];
  if (initial) {
    adopt(initial, { announce: false });
    start();
  }
  // A controller connected directly on an earlier visit comes back unasked.
  void direct.reconnect();

  return {
    readState() {
      return {
        controller,
        settings: { ...settings },
        motion: { ...motion },
        guideOpen: !guide.hidden,
        profile,
        settingUp: Boolean(setup),
      };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (frame) windowRef.cancelAnimationFrame(frame);
      frame = 0;
      setTalk(false);
      endGesture();
      windowRef.clearTimeout(toastTimer);
      windowRef.removeEventListener('gamepadconnected', onConnected);
      windowRef.removeEventListener('gamepaddisconnected', onDisconnected);
      windowRef.removeEventListener('blur', onBlur);
      direct.destroy();
      render(null, directRow);
      documentRef.removeEventListener('keydown', onGuideKey, true);
      root.remove();
    },
  };
}
