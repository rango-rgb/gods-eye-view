const { chromium } = require('playwright');
const out = process.argv[2];
(async () => {
  const b = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  p.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text().slice(0, 200)); });
  await ctx.addInitScript(() => {
    // The browser's view: a raw pad whose sticks never move.
    const REST = [0, 0, 0, 0, -0.07, 0, 0, 0, 0, 1.2857];
    const make = () => ({ id: 'Wireless Gamepad (Vendor: 0000 Product: 0000)', index: 0, connected: true, mapping: '', timestamp: performance.now(),
      axes: REST.slice(), buttons: new Array(14).fill(0).map(() => ({ pressed: false, touched: false, value: 0 })) });
    Object.defineProperty(navigator, 'getGamepads', { value: () => [make()] });
    // WebHID: the same pad, silent until asked for full reports.
    const st = { full: false, sticks: [2048, 2048, 2048, 2048], right: 0, shared: 0, left: 0, sent: [], picked: sessionStorage.getItem('picked') === '1' };
    window.__hid = st;
    const listeners = new Set();
    const device = {
      productName: 'Wireless Gamepad', opened: false, vendorId: 0, productId: 0,
      collections: [{ usagePage: 1, usage: 5, outputReports: [{ reportId: 1, items: [{ reportSize: 8, reportCount: 48 }] }], children: [] }],
      async open() { this.opened = true; },
      async sendReport(id, data) { st.sent.push([id, Array.from(data).slice(0, 12)]); if (id === 1 && data[9] === 3 && data[10] === 0x30) st.full = true; },
      addEventListener(t, fn) { if (t === 'inputreport') listeners.add(fn); },
      removeEventListener(t, fn) { listeners.delete(fn); },
    };
    const pack = (x, y) => [x & 0xff, ((x >> 8) & 0x0f) | ((y & 0x0f) << 4), y >> 4];
    setInterval(() => {
      if (!device.opened) return;
      const bytes = st.full ? [0, 0x8e, st.right, st.shared, st.left, ...pack(st.sticks[0], st.sticks[1]), ...pack(st.sticks[2], st.sticks[3]), 0] : new Array(11).fill(0);
      while (bytes.length < 48) bytes.push(0);
      const data = new DataView(Uint8Array.from(bytes).buffer);
      for (const fn of listeners) fn({ device, reportId: st.full ? 0x30 : 0x3f, data });
    }, 16);
    Object.defineProperty(navigator, 'hid', { value: {
      async requestDevice({ filters }) { st.filters = filters; st.picked = true; sessionStorage.setItem('picked', '1'); return [device]; },
      async getDevices() { return st.picked ? [device] : []; },
      addEventListener() {}, removeEventListener() {},
    } });
  });
  await p.goto('http://localhost:4173/', { waitUntil: 'load' });
  await p.waitForTimeout(15000);
  const log = (k, v) => console.log(k.padEnd(24), typeof v === 'string' ? v : JSON.stringify(v));
  const readout = () => p.evaluate(() => { const txt = document.body.innerText; return { alt: (txt.match(/ALT:\s*([\d.,]+)\s*M/i) || [])[1], coords: (txt.match(/\d+°\d+'[\d.]+"[NS]\s+\d+°\d+'[\d.]+"[EW]/) || [])[0] }; });
  log('setup prompt', await p.evaluate(() => document.querySelector('.gamepad-setup:not([hidden]) .gamepad-setup__prompt')?.textContent ?? '(closed)'));
  log('direct row', await p.evaluate(() => document.querySelector('.gamepad-setup__direct')?.innerText));
  // Dismiss the first-run welcome if it covers the panel.
  await p.screenshot({ path: out + '/7-direct-offer.png' });
  await p.click('[data-gamepad-direct]');
  await p.waitForTimeout(800);
  log('full requested', await p.evaluate(() => window.__hid.full));
  log('setup after', await p.evaluate(() => document.querySelector('.gamepad-setup:not([hidden])') ? 'open' : '(closed)'));
  log('toast', await p.evaluate(() => document.querySelector('.gamepad-toast')?.textContent));
  log('lights sent', await p.evaluate(() => window.__hid.sent.some(([id, d]) => id === 1 && d[9] === 0x30)));
  const before = await readout(); log('before', before);
  await p.evaluate(() => { window.__hid.sticks = [2048, 2048 + 1300, 2048, 2048]; });
  await p.waitForTimeout(1200);
  await p.evaluate(() => { window.__hid.sticks = [2048, 2048, 2048, 2048]; });
  await p.waitForTimeout(1500);
  log('after left stick up', await readout());
  await p.evaluate(() => { window.__hid.right = 0x80; }); await p.waitForTimeout(1200);
  await p.evaluate(() => { window.__hid.right = 0; }); await p.waitForTimeout(1500);
  log('after ZR', await readout());
  await p.evaluate(() => { window.__hid.right = 0x40; }); await p.waitForTimeout(150);
  await p.evaluate(() => { window.__hid.right = 0; }); await p.waitForTimeout(200);
  log('R toast', await p.evaluate(() => document.querySelector('.gamepad-toast')?.textContent));
  await p.waitForTimeout(2500);
  for (let i = 0; i < 4; i += 1) { log('idle ' + i, await readout()); await p.waitForTimeout(1000); }
  log('motion', await p.evaluate(() => window.__gevGamepad?.readState?.().motion ?? null));
  // Reload: reconnects unasked.
  await p.reload({ waitUntil: 'load' }); await p.waitForTimeout(15000);
  log('reload setup', await p.evaluate(() => document.querySelector('.gamepad-setup:not([hidden])') ? 'open' : '(closed)'));
  await p.evaluate(() => { window.__hid.sticks = [2048 + 1300, 2048, 2048, 2048]; });
  const r1 = await readout(); await p.waitForTimeout(1200); const r2 = await readout();
  log('reload stick moves', JSON.stringify(r1) !== JSON.stringify(r2));
  log('errors', errs.slice(0, 6));
  await b.close();
})();
