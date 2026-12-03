import assert from 'node:assert/strict';
import test from 'node:test';
import { BUTTON, identifyController, readIntent } from './gamepadMath.js';
import {
  DIRECT_PAD_INDEX,
  createStickCalibration,
  createSwitchHid,
  declaredOutputLength,
  declaresOutputReport,
  describeReport,
  parseFullReport,
  subcommandPayload,
} from './switchHid.js';

/** A full report body (no report id): sticks 12-bit, buttons as bytes. */
function fullReport({ right = 0, shared = 0, left = 0, sticks = [] } = {}) {
  const [lx = 2048, ly = 2048, rx = 2048, ry = 2048] = sticks;
  const pack = (x, y) => [x & 0xff, ((x >> 8) & 0x0f) | ((y & 0x0f) << 4), y >> 4];
  const bytes = [0x10, 0x8e, right, shared, left, ...pack(lx, ly), ...pack(rx, ry), 0x00];
  while (bytes.length < 48) bytes.push(0);
  return new DataView(Uint8Array.from(bytes).buffer);
}

test('the request for full reports carries a counter, a quiet rumble frame and the subcommand', () => {
  assert.deepEqual(
    [...subcommandPayload(17, 0x03, [0x30])],
    [0x01, 0x00, 0x01, 0x40, 0x40, 0x00, 0x01, 0x40, 0x40, 0x03, 0x30],
  );
  const padded = subcommandPayload(0, 0x03, [0x30], 48);
  assert.equal(padded.length, 48);
  assert.equal(padded[10], 0x30);
  assert.equal(padded[47], 0);
});

test('the declared output size is read from the HID collections', () => {
  const collections = [
    {
      outputReports: [],
      children: [
        {
          outputReports: [
            { reportId: 0x01, items: [{ reportSize: 8, reportCount: 48 }] },
          ],
        },
      ],
    },
  ];
  assert.equal(declaredOutputLength(collections, 0x01), 48);
  assert.equal(declaredOutputLength(collections, 0x10), 0);
  assert.ok(declaresOutputReport(collections, 0x01));
  assert.ok(!declaresOutputReport(collections, 0x80));
  assert.equal(declaredOutputLength(undefined, 0x01), 0);
});

test('a full report reads as standard buttons and raw 12-bit sticks', () => {
  const r = parseFullReport(
    fullReport({
      right: 0x08 | 0x80, // A, ZR
      shared: 0x02 | 0x10, // +, HOME
      left: 0x02 | 0x40, // up, L
      sticks: [4000, 100, 2048, 3000],
    }),
  );
  assert.deepEqual(r.sticks, [4000, 100, 2048, 3000]);
  const on = r.pressed.flatMap((p, i) => (p ? [i] : []));
  assert.deepEqual(
    on.sort((a, b) => a - b),
    [
      BUTTON.faceRight,
      BUTTON.bumperLeft,
      BUTTON.triggerRight,
      BUTTON.start,
      BUTTON.dpadUp,
      BUTTON.home,
    ].sort((a, b) => a - b),
  );
  assert.equal(parseFullReport(new DataView(new ArrayBuffer(4))), null);
});

test('sticks centre where they rest at connect and reach ±1 with up negative', () => {
  const cal = createStickCalibration();
  // Resting a little off the middle, as real sticks do.
  for (let i = 0; i < 8; i += 1) cal.read([2100, 1990, 2048, 2048]);
  assert.deepEqual(
    cal.read([2100, 1990, 2048, 2048]).map((v) => Math.abs(v)),
    [0, 0, 0, 0],
  );
  const up = cal.read([2100, 1990 + 1250, 2048, 2048]);
  assert.ok(Math.abs(up[1] + 1) < 1e-9, 'up is −1');
  const right = cal.read([2100 + 1250, 1990, 2048, 2048]);
  assert.ok(Math.abs(right[0] - 1) < 1e-9);
  // A stick that travels further than expected still tops out at 1 ...
  assert.equal(cal.read([2100 + 1600, 1990, 2048, 2048])[0], 1);
  // ... and the scale grows, so half of that is half.
  assert.ok(Math.abs(cal.read([2100 + 800, 1990, 2048, 2048])[0] - 0.5) < 1e-9);
});

test('a stick held at connect is not taken for the centre', () => {
  const cal = createStickCalibration();
  for (let i = 0; i < 8; i += 1) cal.read([4000, 2048, 2048, 2048]);
  assert.equal(cal.read([2048, 2048, 2048, 2048])[0], 0);
});

test('describeReport prints the report id and the first bytes', () => {
  assert.equal(
    describeReport(0x3f, Uint8Array.of(0, 0, 8, 0, 128), 4),
    '3f · 00 00 08 00',
  );
});

/**
 * A Switch-style pad that, like the PowerA in the field, sends only simple
 * reports until it is asked for full reports.
 */
function fakeController() {
  const listeners = new Set();
  const sent = [];
  let full = false;
  const device = {
    productName: 'Wireless Gamepad',
    opened: false,
    collections: [
      {
        usagePage: 1,
        usage: 5,
        outputReports: [
          { reportId: 0x01, items: [{ reportSize: 8, reportCount: 48 }] },
        ],
        children: [],
      },
    ],
    async open() {
      this.opened = true;
    },
    async sendReport(id, data) {
      sent.push([id, [...data]]);
      if (id === 0x01 && data[9] === 0x03 && data[10] === 0x30) full = true;
    },
    addEventListener(type, fn) {
      if (type === 'inputreport') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'inputreport') listeners.delete(fn);
    },
  };
  const emit = (reportId, data) => {
    for (const fn of listeners) fn({ device, reportId, data });
  };
  return {
    device,
    sent,
    isFull: () => full,
    /** One frame from the controller, in whichever mode it is in. */
    frame(over) {
      if (full) emit(0x30, fullReport(over));
      else emit(0x3f, new DataView(new Uint8Array(11).buffer));
    },
  };
}

function fakeHid(pad) {
  const hidListeners = new Set();
  return {
    picked: 0,
    async requestDevice({ filters }) {
      assert.ok(filters.some((f) => f.usagePage === 1 && f.usage === 5));
      this.picked += 1;
      return [pad.device];
    },
    async getDevices() {
      return this.picked ? [pad.device] : [];
    },
    addEventListener(type, fn) {
      if (type === 'disconnect') hidListeners.add(fn);
    },
    removeEventListener(type, fn) {
      hidListeners.delete(fn);
    },
    unplug() {
      for (const fn of hidListeners) fn({ device: pad.device });
    },
  };
}

/** Timers run by hand. */
function fakeWindow() {
  const timers = new Map();
  let next = 1;
  return {
    setInterval(fn) {
      timers.set(next, fn);
      return next++;
    },
    clearInterval(id) {
      timers.delete(id);
    },
    async tickAll() {
      for (const fn of [...timers.values()]) await fn();
    },
  };
}

test('connecting asks the pad for full reports and presents it as a standard controller', async () => {
  const pad = fakeController();
  const hid = fakeHid(pad);
  const win = fakeWindow();
  let changes = 0;
  const direct = createSwitchHid({
    navigatorRef: { hid },
    windowRef: win,
    onChange: () => (changes += 1),
  });
  assert.ok(direct.supported);
  assert.equal(direct.pad(), null);

  pad.frame(); // simple mode: no sticks, no direct pad yet
  assert.ok(await direct.connect());
  assert.ok(pad.device.opened);
  assert.ok(pad.isFull(), 'the full-report request went out');
  const request = pad.sent.find(([id]) => id === 0x01);
  assert.equal(request[1].length, 48, 'padded to the declared size');
  assert.equal(direct.status(), 'connecting');

  // Sticks at rest for the centre, then the left stick pushed up.
  for (let i = 0; i < 8; i += 1) pad.frame();
  assert.equal(direct.status(), 'live');
  pad.frame({ sticks: [2048, 2048 + 1300, 2048, 2048], right: 0x08 });
  const g = direct.pad();
  assert.equal(g.index, DIRECT_PAD_INDEX);
  assert.equal(g.mapping, 'standard');
  assert.equal(g.axes[1], -1);
  assert.ok(g.buttons[BUTTON.faceRight].pressed);
  // The rest of the controls read it as a Nintendo pad, no setup needed.
  const c = identifyController(g.id, g.mapping);
  assert.equal(c.family, 'nintendo');
  assert.equal(c.name, 'Wireless Gamepad');
  assert.ok(readIntent(g).pan.y > 0.9);

  // Once full reports flow, it stops asking and lights player 1.
  await win.tickAll();
  const lights = pad.sent.find(([id, d]) => id === 0x01 && d[9] === 0x30);
  assert.deepEqual(lights?.[1].slice(9, 11), [0x30, 0x01]);
  assert.ok(changes > 0);

  hid.unplug();
  assert.equal(direct.pad(), null);
  assert.equal(direct.status(), 'idle');

  // Next visit: reconnects without asking.
  assert.ok(await direct.reconnect());
  assert.equal(hid.picked, 1);
  direct.destroy();
});

test('a pad that never switches says so, with what it last sent', async () => {
  const pad = fakeController();
  pad.device.sendReport = async (id, data) => {
    pad.sent.push([id, [...data]]);
  };
  const win = fakeWindow();
  const direct = createSwitchHid({ navigatorRef: { hid: fakeHid(pad) }, windowRef: win });
  await direct.connect();
  pad.frame();
  for (let i = 0; i < 20; i += 1) await win.tickAll();
  assert.equal(direct.status(), 'silent');
  assert.match(direct.lastReport(), /^3f · /);
  assert.equal(direct.pad(), null);
  direct.destroy();
});

test('without WebHID nothing is offered', () => {
  const direct = createSwitchHid({ navigatorRef: {}, windowRef: fakeWindow() });
  assert.equal(direct.supported, false);
  assert.equal(direct.pad(), null);
});
