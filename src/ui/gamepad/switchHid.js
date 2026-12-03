/**
 * The Nintendo Switch controller protocol, as much as reading the sticks
 * takes. Over Bluetooth a Switch-style pad (the Pro Controller, and licensed
 * third-party pads such as PowerA's) starts in a "simple" mode that may send
 * buttons only; a Switch console then asks for the full report mode, whose
 * report 0x30 carries every button and both sticks. A browser does not send
 * that request, so {@link createSwitchHid} sends it over WebHID.
 *
 * Building the request, reading the reports and centring the sticks are
 * pure; the connection takes `navigator` as a parameter. All of it runs
 * under `node --test`.
 */
import { BUTTON } from './gamepadMath.js';

/** Output report that carries a subcommand (with a neutral rumble frame). */
export const SUBCOMMAND_REPORT = 0x01;
/** Subcommands: set the input report mode, and the player lights. */
export const SUBCOMMAND = Object.freeze({ reportMode: 0x03, lights: 0x30 });
/** Report mode argument: full reports (buttons, sticks, motion) at 60 Hz. */
export const FULL_REPORT_MODE = 0x30;
/** Output report 0x80, USB only: handshake, then "talk HID, not USB". */
export const USB_REPORT = 0x80;
export const USB_HANDSHAKE = 0x02;
export const USB_HID_ONLY = 0x04;
/** Input reports that carry buttons and sticks in the full layout. */
export const FULL_REPORTS = Object.freeze(new Set([0x30, 0x31, 0x21]));

/** No rumble, both motors: the frame every subcommand report carries. */
const NEUTRAL_RUMBLE = Object.freeze([
  0x00, 0x01, 0x40, 0x40, 0x00, 0x01, 0x40, 0x40,
]);

/**
 * The payload of output report 0x01 (without the report id): a packet
 * counter, the rumble frame, the subcommand and its arguments.
 * @param {number} counter Packet number; only its low four bits are sent.
 * @param {number} subcommand
 * @param {number[]} [args]
 * @param {number} [length] Pad with zeros to the size the controller
 *   declares for this report, when it declares one.
 */
export function subcommandPayload(counter, subcommand, args = [], length = 0) {
  const bytes = [counter & 0x0f, ...NEUTRAL_RUMBLE, subcommand & 0xff];
  for (const a of args) bytes.push(a & 0xff);
  while (bytes.length < length) bytes.push(0);
  return Uint8Array.from(bytes);
}

/**
 * The size in bytes an HID collection list declares for an output report,
 * or 0 when it does not say.
 * @param {ReadonlyArray<object>|undefined} collections `HIDDevice.collections`.
 * @param {number} reportId
 */
export function declaredOutputLength(collections, reportId) {
  const visit = (list) => {
    for (const c of list ?? []) {
      for (const r of c.outputReports ?? []) {
        if (r.reportId !== reportId) continue;
        let bits = 0;
        for (const item of r.items ?? [])
          bits += (item.reportSize ?? 0) * (item.reportCount ?? 0);
        return Math.ceil(bits / 8);
      }
      const inner = visit(c.children);
      if (inner) return inner;
    }
    return 0;
  };
  return visit(collections);
}

/** Does the collection list declare this output report at all? */
export function declaresOutputReport(collections, reportId) {
  const visit = (list) =>
    (list ?? []).some(
      (c) =>
        (c.outputReports ?? []).some((r) => r.reportId === reportId) ||
        visit(c.children),
    );
  return visit(collections);
}

/** Button bits of a full report → standard button index. [byte, mask, button]. */
const FULL_BUTTONS = Object.freeze([
  // Right byte: Y X B A (SR SL) R ZR.
  [0, 0x01, BUTTON.faceLeft],
  [0, 0x02, BUTTON.faceTop],
  [0, 0x04, BUTTON.faceBottom],
  [0, 0x08, BUTTON.faceRight],
  [0, 0x40, BUTTON.bumperRight],
  [0, 0x80, BUTTON.triggerRight],
  // Shared byte: − + R-stick L-stick HOME capture.
  [1, 0x01, BUTTON.select],
  [1, 0x02, BUTTON.start],
  [1, 0x04, BUTTON.stickRight],
  [1, 0x08, BUTTON.stickLeft],
  [1, 0x10, BUTTON.home],
  [1, 0x20, BUTTON.capture],
  // Left byte: down up right left (SR SL) L ZL.
  [2, 0x01, BUTTON.dpadDown],
  [2, 0x02, BUTTON.dpadUp],
  [2, 0x04, BUTTON.dpadRight],
  [2, 0x08, BUTTON.dpadLeft],
  [2, 0x40, BUTTON.bumperLeft],
  [2, 0x80, BUTTON.triggerLeft],
]);

const byteAt = (data, i) => {
  if (!data) return 0;
  if (typeof data.getUint8 === 'function')
    return i < data.byteLength ? data.getUint8(i) : 0;
  return Number(data[i] ?? 0) & 0xff;
};
const lengthOf = (data) => data?.byteLength ?? data?.length ?? 0;

/**
 * Read a full input report (0x30, 0x31 or 0x21), without its report id:
 * timer, battery, three button bytes, two 12-bit sticks.
 * @param {DataView|ArrayLike<number>} data
 * @returns {{pressed: boolean[], sticks: number[]}|null} 18 standard
 *   buttons, and raw stick readings [lx, ly, rx, ry] (0..4095, up is high).
 */
export function parseFullReport(data) {
  if (lengthOf(data) < 11) return null;
  const pressed = new Array(18).fill(false);
  for (const [byte, mask, button] of FULL_BUTTONS)
    if (byteAt(data, 2 + byte) & mask) pressed[button] = true;
  const stick = (o) => [
    byteAt(data, o) | ((byteAt(data, o + 1) & 0x0f) << 8),
    (byteAt(data, o + 1) >> 4) | (byteAt(data, o + 2) << 4),
  ];
  return { pressed, sticks: [...stick(5), ...stick(8)] };
}

/** Typical stick travel from centre, before a full push has been seen. */
const START_RANGE = 1250;
/** A first reading this far from the middle is a stick held at connect. */
const CENTRE_TRUST = 500;
const MID = 2048;
/** Readings averaged into the centre at connect. */
const CENTRE_SAMPLES = 8;

/**
 * Centre and scale the raw 12-bit sticks without the controller's factory
 * calibration (third-party pads do not all keep it where Nintendo's do):
 * the centre is where the sticks rest at connect, and the travel grows to
 * the furthest push seen, so a full push always reaches ±1.
 */
export function createStickCalibration() {
  const centre = [MID, MID, MID, MID];
  const sums = [0, 0, 0, 0];
  let samples = 0;
  // Travel per axis and direction: [negative, positive].
  const range = Array.from({ length: 4 }, () => [START_RANGE, START_RANGE]);
  return {
    /**
     * @param {number[]} raw [lx, ly, rx, ry], 0..4095, up is high.
     * @returns {number[]} Standard axes: −1..1, right and down positive.
     */
    read(raw) {
      if (samples < CENTRE_SAMPLES) {
        samples += 1;
        for (let i = 0; i < 4; i += 1) sums[i] += raw[i];
        for (let i = 0; i < 4; i += 1) {
          const mean = sums[i] / samples;
          centre[i] = Math.abs(mean - MID) <= CENTRE_TRUST ? mean : MID;
        }
      }
      return raw.map((v, i) => {
        const d = v - centre[i];
        const side = d < 0 ? 0 : 1;
        if (Math.abs(d) > range[i][side]) range[i][side] = Math.abs(d);
        const unit = d / range[i][side];
        // Standard y is positive down; the Switch reads up as high.
        const out = i % 2 === 1 ? -unit : unit;
        return Math.max(-1, Math.min(1, out)) || 0;
      });
    },
  };
}

/** Bytes as hex, for the diagnostic line: "30 · 8e 91 00 00 …". */
export function describeReport(reportId, data, count = 12) {
  const bytes = [];
  for (let i = 0; i < Math.min(count, lengthOf(data)); i += 1)
    bytes.push(byteAt(data, i).toString(16).padStart(2, '0'));
  return `${(reportId & 0xff).toString(16).padStart(2, '0')} · ${bytes.join(' ')}`;
}

/** HID device filters: Nintendo, PowerA, and anything calling itself a gamepad or joystick. */
export const HID_FILTERS = Object.freeze([
  { vendorId: 0x057e },
  { vendorId: 0x20d6 },
  { usagePage: 0x01, usage: 0x05 },
  { usagePage: 0x01, usage: 0x04 },
]);

/** How often, and how many times, to ask for full reports before giving up. */
const ASK_EVERY_MS = 250;
const ASK_TIMES = 16;
/** No full report for this long: the controller went quiet or away. */
const STALE_MS = 1500;
/** The virtual controller's slot, clear of the browser's own (0-3). */
export const DIRECT_PAD_INDEX = 64;

/**
 * Connect a Switch-style controller over WebHID, switch it to full reports
 * and present it as a standard Gamepad.
 * @param {object} options
 * @param {Navigator} [options.navigatorRef]
 * @param {Window} [options.windowRef] For timers.
 * @param {Function} [options.onChange] Called when the direct pad starts or
 *   stops answering, or the status changes.
 */
export function createSwitchHid({
  navigatorRef = globalThis.navigator,
  windowRef = globalThis.window,
  onChange = () => {},
} = {}) {
  const hid = navigatorRef?.hid;
  const supported = Boolean(hid && typeof hid.requestDevice === 'function');
  let device = null;
  /** idle | choosing | connecting | live | silent | failed */
  let status = 'idle';
  let detail = '';
  let lastReport = '';
  let lastFullMs = -Infinity;
  let counter = 0;
  let askTimer = 0;
  let destroyed = false;
  let calibration = createStickCalibration();
  const pad = {
    id: '',
    index: DIRECT_PAD_INDEX,
    connected: true,
    mapping: 'standard',
    timestamp: 0,
    axes: [0, 0, 0, 0],
    buttons: Array.from({ length: 18 }, () => ({
      pressed: false,
      touched: false,
      value: 0,
    })),
  };

  const now = () => globalThis.performance?.now?.() ?? Date.now();
  const setStatus = (next, why = '') => {
    if (status === next && detail === why) return;
    status = next;
    detail = why;
    onChange();
  };

  async function send(reportId, payload) {
    await device.sendReport(reportId, payload);
  }

  async function subcommand(id, args) {
    const declared = declaredOutputLength(
      device.collections,
      SUBCOMMAND_REPORT,
    );
    counter = (counter + 1) & 0x0f;
    try {
      await send(
        SUBCOMMAND_REPORT,
        subcommandPayload(counter, id, args, declared),
      );
    } catch (error) {
      // Some systems want the report at its declared size, some at the
      // controller's usual 48 bytes, some unpadded.
      if (declared === 48) throw error;
      await send(SUBCOMMAND_REPORT, subcommandPayload(counter, id, args, 48));
    }
  }

  function stopAsking() {
    if (askTimer) windowRef?.clearInterval?.(askTimer);
    askTimer = 0;
  }

  async function askForFullReports() {
    stopAsking();
    if (declaresOutputReport(device.collections, USB_REPORT)) {
      // Wired: the controller first wants a USB handshake.
      try {
        await send(USB_REPORT, Uint8Array.of(USB_HANDSHAKE));
        await send(USB_REPORT, Uint8Array.of(USB_HID_ONLY));
      } catch {
        /* not every wired pad takes these */
      }
    }
    let tries = 0;
    let lastError = null;
    const ask = async () => {
      if (destroyed || !device) return stopAsking();
      if (now() - lastFullMs < STALE_MS) {
        stopAsking();
        // Player light 1 on: the sign a Switch gives that it took the pad.
        subcommand(SUBCOMMAND.lights, [0x01]).catch(() => {});
        return;
      }
      tries += 1;
      if (tries > ASK_TIMES) {
        stopAsking();
        setStatus(
          'silent',
          lastError
            ? String(lastError.message ?? lastError)
            : 'no full reports',
        );
        return;
      }
      try {
        await subcommand(SUBCOMMAND.reportMode, [FULL_REPORT_MODE]);
      } catch (error) {
        lastError = error;
      }
    };
    askTimer = windowRef?.setInterval?.(ask, ASK_EVERY_MS) ?? 0;
    await ask();
  }

  function onReport(event) {
    if (event.device !== device) return;
    lastReport = describeReport(event.reportId, event.data);
    if (!FULL_REPORTS.has(event.reportId)) return;
    const parsed = parseFullReport(event.data);
    if (!parsed) return;
    const t = now();
    const resumed = t - lastFullMs > STALE_MS;
    lastFullMs = t;
    pad.timestamp = t;
    pad.axes = calibration.read(parsed.sticks);
    parsed.pressed.forEach((on, i) => {
      const b = pad.buttons[i];
      b.pressed = on;
      b.touched = on;
      b.value = on ? 1 : 0;
    });
    if (status !== 'live') setStatus('live');
    else if (resumed) onChange();
  }

  function onDisconnect(event) {
    if (event.device !== device) return;
    release();
    setStatus('idle', 'disconnected');
  }

  function release() {
    stopAsking();
    device?.removeEventListener?.('inputreport', onReport);
    device = null;
    lastFullMs = -Infinity;
  }

  async function attach(next) {
    release();
    device = next;
    calibration = createStickCalibration();
    pad.id = `${next.productName || 'Switch controller'} (STANDARD GAMEPAD Vendor: 057e Product: 2009)`;
    setStatus('connecting');
    try {
      if (!next.opened) await next.open();
    } catch (error) {
      release();
      setStatus('failed', String(error?.message ?? error));
      return false;
    }
    next.addEventListener('inputreport', onReport);
    await askForFullReports();
    return true;
  }

  if (supported) hid.addEventListener?.('disconnect', onDisconnect);

  return {
    supported,
    /** Ask the person to pick the controller. Needs a click. */
    async connect() {
      if (!supported) return false;
      setStatus('choosing');
      let picked;
      try {
        [picked] = await hid.requestDevice({ filters: [...HID_FILTERS] });
      } catch (error) {
        setStatus('failed', String(error?.message ?? error));
        return false;
      }
      if (!picked) {
        setStatus('idle', 'none chosen');
        return false;
      }
      return attach(picked);
    },
    /** Reconnect a controller picked on an earlier visit, without asking. */
    async reconnect() {
      if (!supported || device) return false;
      try {
        const known = await hid.getDevices();
        if (known?.length) return attach(known[0]);
      } catch {
        /* permission gone */
      }
      return false;
    },
    /** The direct controller as a standard Gamepad while it answers. */
    pad() {
      if (status !== 'live' || now() - lastFullMs > STALE_MS) return null;
      return pad;
    },
    status: () => status,
    detail: () => detail,
    lastReport: () => lastReport,
    deviceName: () => device?.productName ?? '',
    destroy() {
      destroyed = true;
      release();
      if (supported) hid.removeEventListener?.('disconnect', onDisconnect);
    },
  };
}
