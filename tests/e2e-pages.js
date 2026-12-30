// End-to-end page-load suite.
//
// Serves the repo over a throwaway static server, then loads every page in
// headless Chromium as a logged-in user (faked session in localStorage) and
// fails on any uncaught page error, non-network console error, or blank body.
// Runs the full matrix: {desktop, mobile} viewports × {fresh, seeded} data.
//
// External requests (Supabase) are aborted — the app must tolerate offline.
// Screenshots land in tests/screenshots/<profile>/ for artifact upload.
//
// Usage: node tests/e2e-pages.js

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(__dirname, 'screenshots');
const PORT = 8619;
const BASE = `http://127.0.0.1:${PORT}/`;

const PAGES = [
  'index.html',
  'vault-pine-collective.html',
  'analytics.html',
  'expenses.html',
  'goals-dashboard.html',
  'guru.html',
  'production.html',
  'review.html',
  'content.html',
  'growth.html',
  'events.html',
  'inventory.html',
  'show.html',
  'wheel.html',
  'vendor-calendar.html',
  'event-signup.html',
];

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const urlPath = decodeURIComponent(req.url.split('?')[0]);
      const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
      const file = path.join(ROOT, rel);
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      });
      fs.createReadStream(file).pipe(res);
    });
    srv.listen(PORT, '127.0.0.1', () => resolve(srv));
  });
}

// Small fixture: enough data to exercise charts, insights, and the events
// matrix without depending on any seed data baked into the app itself.
function seedData(monthOffsets) {
  const mk = (off, day) => {
    const d = new Date();
    d.setDate(1);
    d.setMonth(d.getMonth() + off);
    d.setDate(day);
    return d.toISOString().slice(0, 10);
  };
  return {
    vp_orders_v2: JSON.stringify([
      {
        id: 'o1',
        date: mk(-2, 5),
        customer: 'Alice',
        product: 'Test Set',
        sets: 1,
        salePrice: 90,
        cogs: 21,
        referredBy: '',
        notes: '',
        payStatus: 'paid',
        fulfillStatus: 'completed',
      },
      {
        id: 'o2',
        date: mk(-2, 18),
        customer: 'Bob',
        product: 'Test Set',
        sets: 2,
        salePrice: 170,
        cogs: 42,
        referredBy: 'Alice',
        notes: '',
        payStatus: 'paid',
        fulfillStatus: 'completed',
      },
      {
        id: 'o3',
        date: mk(-1, 9),
        customer: 'Cara',
        product: 'Test Set',
        sets: 1,
        salePrice: 95,
        cogs: 21,
        referredBy: 'Alice',
        notes: '',
        payStatus: 'unpaid',
        fulfillStatus: 'in_progress',
      },
      {
        id: 'o4',
        date: mk(-1, 21),
        customer: 'Alice',
        product: 'Test Set',
        sets: 3,
        salePrice: 260,
        cogs: 63,
        referredBy: '',
        notes: '',
        payStatus: 'paid',
        fulfillStatus: 'completed',
      },
      {
        id: 'o5',
        date: mk(0, 1),
        customer: 'Dan',
        product: 'Test Set',
        sets: 1,
        salePrice: 100,
        cogs: 21,
        referredBy: 'Bob',
        notes: '',
        payStatus: 'partial',
        fulfillStatus: 'in_progress',
      },
    ]),
    riser_filament_v1: JSON.stringify([
      { id: 'tf1', date: mk(-2, 3), qty: 4, total: 52, brand: 'TestBrand', notes: 'PLA' },
      { id: 'tf2', date: mk(-1, 12), qty: 4, total: 46, brand: 'TestBrand', notes: 'PLA' },
    ]),
    vpc_events_v1: JSON.stringify([
      { id: 'e1', name: 'Test Con', date: mk(0, 20), venue: 'Hall A', tablePrice: 60 },
    ]),
    vpc_vendors_v1: JSON.stringify([{ id: 'v1', name: 'Vendor One', contact: '' }]),
    vpc_tables_v1: JSON.stringify([
      { id: 't1', eventId: 'e1', vendorId: 'v1', price: 100, qty: 2, paid: true },
    ]),
    vpc_card_inventory_v1: JSON.stringify([
      {
        id: 'i1',
        name: 'Charizard ex 199/165',
        cat: 'singles',
        qty: 2,
        cost: 80,
        value: 120,
        notes: 'NM',
      },
      { id: 'i2', name: 'PSA 10 Pikachu', cat: 'slabs', qty: 1, cost: 150, value: 260, notes: '' },
      {
        id: 'i3',
        name: 'Surging Sparks ETB',
        cat: 'sealed',
        qty: 3,
        cost: 45,
        value: 65,
        notes: '',
      },
    ]),
    vpc_growth_v1: JSON.stringify({
      handle: '@vaultpine',
      goal: 1000,
      endpoint: '',
      snapshots: [
        {
          id: 'g1',
          date: mk(-2, 1),
          followers: 120,
          following: 180,
          posts: 20,
          reach: 400,
          note: '',
        },
        {
          id: 'g2',
          date: mk(-1, 1),
          followers: 210,
          following: 190,
          posts: 28,
          reach: 900,
          note: 'Reel hit Explore',
        },
        {
          id: 'g3',
          date: mk(0, 1),
          followers: 340,
          following: 205,
          posts: 36,
          reach: 1500,
          note: '',
        },
      ],
    }),
  };
}

// Explicit empty state: the storage keys exist but hold no records, so the
// app's first-run seeding must NOT kick in. Exercises every empty-data guard
// (charts, KPIs, insights) — the state a user reaches by deleting everything.
function emptyData() {
  return {
    vp_orders_v2: '[]',
    riser_filament_v1: '[]',
    riser_filament_seed_migrated_v1: '1',
  };
}

// Console noise that is EXPECTED because we abort all external requests.
function isOfflineNoise(text) {
  return /Failed to load resource|net::ERR_FAILED|ERR_INTERNET_DISCONNECTED/i.test(text);
}

async function runProfile(browser, { name, viewport, mobile, seeded }) {
  const failures = [];
  const ctx = await browser.newContext({
    viewport,
    deviceScaleFactor: mobile ? 2 : 1,
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: 'block',
  });
  await ctx.route(
    (u) => !u.href.startsWith(BASE),
    (r) => r.abort()
  );
  await ctx.addInitScript(
    (seed) => {
      localStorage.setItem(
        'vpc_auth_session',
        JSON.stringify({
          access_token: 'test-token',
          refresh_token: 'test-refresh',
          expires_at: Date.now() + 86400000,
          user: { id: 'test-user', email: 'test@example.com' },
        })
      );
      if (seed) for (const [k, v] of Object.entries(seed)) localStorage.setItem(k, v);
    },
    seeded === 'empty' ? emptyData() : seeded ? seedData() : null
  );

  const dir = path.join(SHOTS, name);
  fs.mkdirSync(dir, { recursive: true });

  for (const pageName of PAGES) {
    const pg = await ctx.newPage();
    const errs = [];
    pg.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
    pg.on('console', (m) => {
      if (m.type() === 'error' && !isOfflineNoise(m.text()))
        errs.push(`console: ${m.text().slice(0, 160)}`);
    });
    try {
      await pg.goto(BASE + pageName, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await pg.waitForTimeout(700);
      const textLen = await pg.evaluate(() => document.body.innerText.trim().length);
      if (textLen < 40) errs.push(`blank body (innerText length ${textLen})`);
      await pg.screenshot({ path: path.join(dir, pageName.replace('.html', '.png')) });
    } catch (e) {
      errs.push(`navigation: ${e.message.split('\n')[0]}`);
    }
    for (const e of errs) failures.push(`[${name}] ${pageName}: ${e}`);
    await pg.close();
  }

  // Sales Hub: every tab must activate its panel without errors.
  {
    const pg = await ctx.newPage();
    const errs = [];
    pg.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
    await pg.goto(BASE + 'vault-pine-collective.html', {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    });
    await pg.waitForTimeout(500);
    for (const tab of ['overview', 'orders', 'customers', 'projections', 'insights', 'filament']) {
      await pg.click(`.tab[data-tab="${tab}"]`);
      await pg.waitForTimeout(250);
      const visible = await pg.evaluate(
        (t) => document.getElementById('panel-' + t)?.offsetParent !== null,
        tab
      );
      if (!visible) errs.push(`tab "${tab}": panel not visible after click`);
      await pg.screenshot({ path: path.join(dir, `vpc-tab-${tab}.png`) });
    }
    for (const e of errs) failures.push(`[${name}] sales-hub tabs: ${e}`);
    await pg.close();
  }

  // Custom categories: create one from the app navigation ("New category" in
  // the sidebar, or in the More sheet on phones), confirm its tracker renders
  // and gets a nav link, then delete it — all without page errors.
  {
    const pg = await ctx.newPage();
    const errs = [];
    pg.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
    pg.on('dialog', (d) => d.accept());
    await pg.goto(BASE + 'vault-pine-collective.html', {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    });
    await pg.waitForTimeout(500);
    if (mobile) {
      await pg.click('.vpc-tabbar [data-nav-action="more"]');
      await pg.waitForTimeout(500);
      await pg.click('.vpc-sheet [data-nav-action="newcat"]');
    } else {
      await pg.click('.vpc-sidebar [data-nav-action="newcat"]');
    }
    await pg.fill('#cmName', 'E2E Widgets');
    await pg.fill('#cmUnit', 'widget');
    await pg.click('#cmSave');
    await pg.waitForTimeout(300);
    const created = await pg.evaluate(
      () =>
        !!document.querySelector('.vpc-nav a[href$="#cat-e2ewidgets"]') &&
        document.getElementById('section-cat-e2ewidgets')?.classList.contains('active')
    );
    if (!created) errs.push('category nav link/section not created');
    await pg.screenshot({ path: path.join(dir, 'vpc-custom-category.png') });
    await pg.evaluate(() => openCatModal('e2ewidgets'));
    await pg.waitForTimeout(200);
    await pg.click('#cmDelete');
    await pg.waitForTimeout(300);
    const deleted = await pg.evaluate(
      () => !document.querySelector('.vpc-nav a[href$="#cat-e2ewidgets"]')
    );
    if (!deleted) errs.push('category not deleted');
    for (const e of errs) failures.push(`[${name}] custom category: ${e}`);
    await pg.close();
  }

  // Events: ROI tab must be visible; empty profile must show the empty state.
  {
    const pg = await ctx.newPage();
    const errs = [];
    pg.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
    await pg.goto(BASE + 'events.html', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await pg.waitForTimeout(500);
    if (!seeded) {
      const emptyVisible = await pg.evaluate(
        () => document.getElementById('empty-state')?.offsetParent !== null
      );
      if (!emptyVisible) errs.push('empty state not visible with no data');
    }
    await pg.click('.ev-tab[data-tab="roi"]');
    await pg.waitForTimeout(300);
    const roiVisible = await pg.evaluate(
      () => document.getElementById('panel-roi')?.offsetParent !== null
    );
    if (!roiVisible) errs.push('ROI panel not visible after clicking its tab');
    for (const e of errs) failures.push(`[${name}] events: ${e}`);
    await pg.close();
  }

  // Inventory: every category filter must re-render without errors, and the
  // seeded profile must show all three seeded items under "All".
  {
    const pg = await ctx.newPage();
    const errs = [];
    pg.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
    await pg.goto(BASE + 'inventory.html', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await pg.waitForTimeout(400);
    for (const cat of ['singles', 'slabs', 'sealed', 'all']) {
      await pg.click(`.filter-pill[data-cat="${cat}"]`);
      await pg.waitForTimeout(150);
    }
    if (seeded === true) {
      const rows = await pg.evaluate(() => document.querySelectorAll('table.inv tbody tr').length);
      if (rows !== 3) errs.push(`expected 3 seeded inventory rows, saw ${rows}`);
    }
    await pg.screenshot({ path: path.join(dir, 'inventory-filters.png') });
    for (const e of errs) failures.push(`[${name}] inventory: ${e}`);
    await pg.close();
  }

  // Show Mode: once the first cloud pull settles, a tap logs a sale dated
  // today and the total moves; Undo takes it back.
  {
    const pg = await ctx.newPage();
    const errs = [];
    pg.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
    await pg.goto(BASE + 'show.html', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await pg.waitForFunction(() => document.getElementById('sWait')?.hidden, null, {
      timeout: 12000,
    });
    const tags = () => pg.evaluate(() => JSON.parse(localStorage.getItem('vp_jettags_v1') || '[]'));
    const before = (await tags()).length;
    await pg.click('.sell[data-key="jt"]');
    await pg.waitForTimeout(600);
    const after = await tags();
    const rec = after[after.length - 1];
    const today = await pg.evaluate(() => new Date().toLocaleDateString('en-CA'));
    if (after.length !== before + 1 || !rec || rec.date !== today)
      errs.push('a Jet Tag tap did not log a sale for today');
    const total = await pg.$eval('#sTotal', (e) => e.textContent);
    if (total === '$0') errs.push('the total did not move');
    await pg.screenshot({ path: path.join(dir, 'show-mode-logged.png') });
    await pg.click('#sUndo');
    await pg.waitForTimeout(400);
    if ((await tags()).length !== before) errs.push('Undo did not take the sale back');
    for (const e of errs) failures.push(`[${name}] show mode: ${e}`);
    await pg.close();
  }

  // Spin the Wheel: a set winner is where the next spin lands, and in Last
  // one standing that person is never knocked out.
  {
    const pg = await ctx.newPage();
    const errs = [];
    pg.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
    await pg.emulateMedia({ reducedMotion: 'reduce' }); // short spins
    await pg.goto(BASE + 'wheel.html', { waitUntil: 'load', timeout: 15000 });
    if (await pg.isEnabled('#hub')) errs.push('an empty wheel can be spun');
    await pg.fill('#names', 'Ann, Ben, Cy <b>, Dee');
    const setWinner = async (label) => {
      for (let i = 0; i < 3; i++) await pg.click('#title');
      await pg.selectOption('#chosen', { label });
      await pg.click('#hostDone');
    };
    const winner = async () => {
      await pg.waitForSelector('#winSheet.open', { timeout: 20000 });
      return pg.textContent('#winName');
    };
    await setWinner('Cy <b>');
    await pg.click('#hub');
    const picked = await winner();
    if (picked !== 'Cy <b>') errs.push(`the spin landed on ${picked}, not the set winner`);
    await pg.screenshot({ path: path.join(dir, 'wheel-winner.png') });
    await pg.click('#winClose');
    if (await pg.$('.wheel-ptr.is-set')) errs.push('a one-spin winner stayed set');
    await pg.click('#modeSeg [data-value="last"]');
    await pg.check('#auto');
    await setWinner('Ben');
    await pg.click('#spin');
    const left = await winner();
    if (left !== 'Ben') errs.push(`${left} was left standing, not the set winner`);
    const outs = await pg.$$eval('#outs li', (l) => l.length);
    if (outs !== 3) errs.push(`${outs} names were knocked out, not 3`);
    await pg.click('#winNew');

    // A game left partway survives a refresh, and its list can't be edited.
    await pg.uncheck('#auto');
    await pg.click('#hub');
    await pg.waitForFunction(() => document.querySelectorAll('#outs li').length === 1);
    await pg.reload({ waitUntil: 'load' });
    if ((await pg.$$('#outs li')).length !== 1) errs.push('a refresh lost the game');
    if (!(await pg.$eval('#names', (b) => b.readOnly))) errs.push('the list can change mid-game');
    pg.once('dialog', (d) => d.dismiss());
    await pg.click('#reset');
    if ((await pg.$$('#outs li')).length !== 1) errs.push('the game restarted without a yes');
    pg.once('dialog', (d) => d.accept());
    await pg.click('#modeSeg [data-value="pick"]');
    if ((await pg.$$('#outs li')).length) errs.push('switching games kept the old one');
    if ((await pg.$$('#winners li')).length !== 2) errs.push('past winners are not both listed');

    // Repeated names are pointed out, and one tap removes them.
    await pg.fill('#names', 'Ann\nBen\nann\nBen');
    if (!/^2 names/.test(await pg.textContent('#dupesText'))) errs.push('repeats were not counted');
    await pg.click('#dedupe');
    if ((await pg.inputValue('#names')) !== 'Ann\nBen') errs.push('repeats were not removed');

    // The presentation view shows only the wheel; stray keys don't leave it.
    await pg.click('#presentBtn');
    await pg.keyboard.press('s');
    await pg.waitForTimeout(400);
    if (!pg.url().endsWith('wheel.html')) errs.push('a stray key left the page');
    else {
      if (await pg.isVisible('.wheel-panel')) errs.push('the presentation view shows the list');
      const fits = await pg.$eval(
        '#stage',
        (el) => el.getBoundingClientRect().bottom <= innerHeight
      );
      if (!fits) errs.push('the wheel does not fit the screen');
      await pg.screenshot({ path: path.join(dir, 'wheel-presenting.png') });
      await pg.click('#presentBtn');
      if (!(await pg.isVisible('.wheel-panel'))) errs.push('the list did not come back');
    }
    for (const e of errs) failures.push(`[${name}] wheel: ${e}`);
    await pg.close();
  }

  // Orders: a colour can be set in place (the desktop table) or from the
  // order sheet (phones), and it's saved on the order.
  if (seeded !== 'empty') {
    const pg = await ctx.newPage();
    const errs = [];
    pg.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
    await pg.goto(BASE + 'vault-pine-collective.html#orders', {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    });
    await pg.waitForTimeout(600);
    const first = mobile ? '#orderList .order-row' : '#orderTable tr[data-id]';
    const id = await pg.$eval(first, (e) => e.dataset.id).catch(() => null);
    if (!id) errs.push('no order to edit');
    else {
      if (mobile) {
        await pg.click(first);
        await pg.waitForTimeout(500);
        // Phones open the order sheet at half; a tap on its grabber lifts it
        // to full, where the Color row is, as a person would.
        const sheet = await pg.$eval('#orderSheet > .modal', (m) => {
          const r = m.getBoundingClientRect();
          return { stop: m.dataset.stop || null, x: r.left + r.width / 2, y: r.top + 8 };
        });
        if (sheet.stop !== 'half') errs.push(`the order sheet opened at ${sheet.stop}, not half`);
        await pg.touchscreen.tap(sheet.x, sheet.y);
        await pg.waitForTimeout(500);
        const lifted = await pg.$eval('#orderSheet > .modal', (m) => m.dataset.stop || null);
        if (lifted !== 'full') errs.push(`a tap on the grabber left the sheet at ${lifted}`);
        await pg.click('#osColor');
      } else await pg.click(`#orderTable tr[data-id="${id}"] .color-chip`);
      await pg.waitForTimeout(250);
      await pg.click('.color-pop .swatch-btn[data-color="Blue"]');
      await pg.waitForTimeout(300);
      const saved = await pg.evaluate(
        (oid) => (JSON.parse(localStorage.getItem('vp_orders_v2')) || []).find((x) => x.id === oid),
        id
      );
      if (!saved || saved.color !== 'Blue') errs.push('the colour was not saved');
    }
    for (const e of errs) failures.push(`[${name}] order colour: ${e}`);
    await pg.close();
  }

  await ctx.close();
  return failures;
}

// ── Fake Supabase (app_data REST) shared by the sync tests ─────────────────
// Models the parts of PostgREST the sync layer uses, against one in-Node
// `cloud` object so several browser contexts (= devices) share it:
//   GET    app_data?key=eq.K | key=in.(…)   → matching rows
//   POST   insert; 409 if the row exists, unless Prefer: merge-duplicates
//   PATCH  app_data?key=eq.K&updated_at=eq.V → [row] if V still matches, else []
// updated_at is stored exactly as the client sent it, as the real table does.
async function installFakeSupabase(ctx, cloud, { getDelay = 0, onWrite = () => {} } = {}) {
  const SUPA = 'https://cqvnspbdfmgwcutezmqe.supabase.co';
  const json = (route, status, body) =>
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  await ctx.route(
    (u) => u.href.startsWith(SUPA),
    async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname.startsWith('/auth/v1/')) return json(route, 200, {});
      if (!url.pathname.endsWith('/rest/v1/app_data')) return json(route, 200, []);
      const keyF = url.searchParams.get('key') || '';
      const want = keyF.startsWith('eq.')
        ? [keyF.slice(3)]
        : keyF.startsWith('in.(')
          ? keyF
              .slice(4, -1)
              .split(',')
              .map((k) => k.replace(/^"|"$/g, ''))
          : null;
      const row = (key) => ({ key, value: cloud[key].value, updated_at: cloud[key].updated_at });
      const method = req.method();
      if (method === 'GET') {
        // Snapshot first, then stall — a slow pull lands carrying old data.
        const rows = Object.keys(cloud)
          .filter((k) => !want || want.includes(k))
          .map(row);
        if (getDelay) await new Promise((r) => setTimeout(r, getDelay));
        return json(route, 200, rows);
      }
      const rec = JSON.parse(req.postData() || '{}');
      if (method === 'POST') {
        const upsert = /merge-duplicates/.test(req.headers()['prefer'] || '');
        if (cloud[rec.key] && !upsert) return json(route, 409, { code: '23505' });
        cloud[rec.key] = { value: rec.value, updated_at: rec.updated_at };
        onWrite(rec.key, rec.value);
        return json(route, 201, [row(rec.key)]);
      }
      if (method === 'PATCH') {
        const key = want && want[0];
        const verF = url.searchParams.get('updated_at') || '';
        if (!key || !cloud[key] || (verF && verF.slice(3) !== cloud[key].updated_at))
          return json(route, 200, []);
        cloud[key] = { value: rec.value, updated_at: rec.updated_at };
        onWrite(key, rec.value);
        return json(route, 200, [row(key)]);
      }
      return json(route, 200, []);
    }
  );
  await ctx.addInitScript(() => {
    localStorage.setItem(
      'vpc_auth_session',
      JSON.stringify({
        access_token: 'test-token',
        refresh_token: 'test-refresh',
        expires_at: Date.now() + 86400000,
        user: { id: 'test-user', email: 'test@example.com' },
      })
    );
  });
}

// Two devices, one account: edits made on each before they sync must ALL
// survive on both devices and in the cloud — adds, a delete, an edit made
// offline, and a device whose clock runs ahead. Uses the card inventory key
// through the page's own localStorage, the same path every page saves by.
async function runMultiDeviceSyncTest(browser) {
  const failures = [];
  const KEY = 'vpc_card_inventory_v1';
  const item = (id, name) => ({ id, name, cat: 'singles', qty: 1, cost: 1, value: 2, notes: '' });
  const cloud = {
    [KEY]: {
      value: [item('x', 'Shared card'), item('y', 'Second card')],
      updated_at: '2026-01-01T00:00:00.000Z',
    },
  };
  const open = async (clockAheadMs = 0) => {
    const ctx = await browser.newContext({ serviceWorkers: 'block' });
    await installFakeSupabase(ctx, cloud);
    if (clockAheadMs)
      await ctx.addInitScript((ms) => {
        const RealDate = Date;
        const now = () => RealDate.now() + ms;
        // eslint-disable-next-line no-global-assign
        Date = class extends RealDate {
          constructor(...a) {
            a.length ? super(...a) : super(now());
          }
          static now() {
            return now();
          }
        };
      }, clockAheadMs);
    const pg = await ctx.newPage();
    pg.on('pageerror', (e) => failures.push(`[multi-device] pageerror: ${e.message}`));
    await pg.goto(BASE + 'inventory.html', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await pg.evaluate(() => window.VpcSync && VpcSync.ready);
    return { ctx, pg };
  };
  const names = async (pg) =>
    pg.evaluate(
      (k) =>
        JSON.parse(localStorage.getItem(k) || '[]')
          .map((i) => i.id)
          .sort(),
      KEY
    );
  const edit = (pg, fn) =>
    pg.evaluate(
      ([k, src]) => {
        const arr = JSON.parse(localStorage.getItem(k) || '[]');
        localStorage.setItem(k, JSON.stringify(new Function('arr', src)(arr)));
      },
      [KEY, fn]
    );
  const settle = (ms = 1200) => new Promise((r) => setTimeout(r, ms));
  const sync = (pg) => pg.evaluate(() => VpcSync.sync());
  const expectAll = async (label, want, devices) => {
    const cloudIds = cloud[KEY].value.map((i) => i.id).sort();
    if (JSON.stringify(cloudIds) !== JSON.stringify(want))
      failures.push(`[multi-device] ${label}: cloud has ${cloudIds}, want ${want}`);
    for (const [n, d] of Object.entries(devices)) {
      const got = await names(d.pg);
      if (JSON.stringify(got) !== JSON.stringify(want))
        failures.push(`[multi-device] ${label}: device ${n} has ${got}, want ${want}`);
    }
  };

  // B's clock runs 10 minutes ahead of A's.
  const A = await open();
  const B = await open(10 * 60 * 1000);

  // 1. Both add a card before either has synced the other's change.
  await edit(A.pg, `return [...arr, ${JSON.stringify(item('a', 'From A'))}]`);
  await edit(B.pg, `return [...arr, ${JSON.stringify(item('b', 'From B'))}]`);
  await settle();
  await sync(A.pg);
  await sync(B.pg);
  await sync(A.pg);
  await expectAll('concurrent adds', ['a', 'b', 'x', 'y'], { A, B });

  // 2. A (slow clock) edits a card; B (fast clock) must still pick it up.
  await edit(A.pg, `return arr.map(i => i.id === 'y' ? { ...i, name: 'Renamed on A' } : i)`);
  await settle();
  await sync(B.pg);
  const bY = await B.pg.evaluate(
    (k) => (JSON.parse(localStorage.getItem(k) || '[]').find((i) => i.id === 'y') || {}).name,
    KEY
  );
  if (bY !== 'Renamed on A')
    failures.push(`[multi-device] clock skew: device B shows "${bY}" for y, want "Renamed on A"`);

  // 3. B goes offline and adds a card; meanwhile A deletes x. Back online,
  //    B's offline card must survive and x must stay deleted.
  await B.ctx.setOffline(true);
  await edit(B.pg, `return [...arr, ${JSON.stringify(item('c', 'Offline on B'))}]`);
  await edit(A.pg, `return arr.filter(i => i.id !== 'x')`);
  await settle();
  await B.ctx.setOffline(false);
  await B.pg.evaluate(() => window.dispatchEvent(new Event('online')));
  await settle();
  await sync(B.pg);
  await sync(A.pg);
  await expectAll('offline edit + delete', ['a', 'b', 'c', 'y'], { A, B });

  await A.ctx.close();
  await B.ctx.close();

  // 4. A brand-new device starts with the built-in order history (stamped as
  //    starter data). The account's real orders must replace it locally, and
  //    the starter copy must never be pushed over the cloud.
  const realOrders = [
    { id: 'real1', date: '2026-11-01', customer: 'Real', salePrice: 50, cogs: 10 },
  ];
  cloud.vp_orders_v2 = { value: realOrders, updated_at: '2026-11-01T00:00:00.000Z' };
  const C = await open();
  await C.pg.goto(BASE + 'vault-pine-collective.html', { waitUntil: 'domcontentloaded' });
  await C.pg.evaluate(() => window.VpcSync && VpcSync.ready);
  await settle();
  const cOrders = await C.pg.evaluate(() =>
    JSON.parse(localStorage.getItem('vp_orders_v2') || '[]').map((o) => o.id)
  );
  if (JSON.stringify(cOrders) !== '["real1"]')
    failures.push(`[multi-device] new device: local orders ${cOrders}, want real1 only`);
  const cloudOrders = cloud.vp_orders_v2.value.map((o) => o.id);
  if (JSON.stringify(cloudOrders) !== '["real1"]')
    failures.push(`[multi-device] new device overwrote cloud orders: ${cloudOrders}`);
  await C.ctx.close();
  return failures;
}

// An order logged on the phone must reach the desktop's screen, not just its
// storage, and must leave the phone even if it is locked straight away.
async function runOrderSyncTest(browser) {
  const failures = [];
  const order = (id, customer) => ({
    id,
    date: new Date().toLocaleDateString('en-CA'),
    customer,
    product: 'Custom',
    sets: 1,
    salePrice: 50,
    cogs: 10,
  });
  const cloud = {
    vp_orders_v2: {
      value: [order('o1', 'First Customer')],
      updated_at: '2026-01-01T00:00:00.000Z',
    },
  };
  const open = async () => {
    const ctx = await browser.newContext({ serviceWorkers: 'block' });
    await installFakeSupabase(ctx, cloud);
    const pg = await ctx.newPage();
    pg.on('pageerror', (e) => failures.push(`[order-sync] pageerror: ${e.message}`));
    await pg.goto(BASE + 'vault-pine-collective.html', { waitUntil: 'domcontentloaded' });
    await pg.evaluate(() => VpcSync.ready);
    return { ctx, pg };
  };
  const phone = await open();
  const desktop = await open();

  // Locked right after saving: the page is hidden before the 800ms debounce.
  await phone.pg.evaluate(
    (o) => {
      saveOrder(o);
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    },
    order('o2', 'Phone Customer')
  );
  await phone.pg.waitForTimeout(400);
  if (!cloud.vp_orders_v2.value.some((o) => o.id === 'o2'))
    failures.push('[order-sync] order not sent when the phone was locked right after saving');
  await phone.pg.waitForTimeout(1000);

  // "Sync now" on the desktop draws the new order without a reload.
  await desktop.pg.evaluate(() => runNavAction('sync'));
  await desktop.pg.waitForTimeout(600);
  const shown = await desktop.pg.evaluate(() =>
    document.getElementById('orderList').textContent.includes('Phone Customer')
  );
  if (!shown) failures.push('[order-sync] "Sync now" pulled the order but did not show it');

  // A change that lost its place in the upload queue (or never got one) must
  // still be sent by the next sync, not sit on the phone looking "Synced".
  await phone.pg.evaluate(
    async (o) => {
      const orders = [...rawOrders(), o];
      Object.getPrototypeOf(localStorage).setItem.call(
        localStorage,
        'vp_orders_v2',
        JSON.stringify(orders)
      );
      localStorage.removeItem('vpc_push_queue');
      await VpcSync.sync();
    },
    order('o3', 'Stranded Customer')
  );
  if (!cloud.vp_orders_v2.value.some((o) => o.id === 'o3'))
    failures.push('[order-sync] a change missing from the upload queue was never sent');

  // A failed token refresh signs the device out only when it was refused.
  for (const [status, keeps] of [
    [503, true],
    [400, false],
  ]) {
    const kept = await desktop.pg.evaluate(async (st) => {
      const realFetch = window.fetch;
      const before = VpcAuth.get() || { refresh_token: 'r', user: { id: 'test-user' } };
      VpcAuth.save({ ...before, expires_at: 0 });
      window.fetch = async () => new Response('{}', { status: st });
      await VpcAuth.getValid();
      window.fetch = realFetch;
      return !!localStorage.getItem('vpc_auth_session');
    }, status);
    if (kept !== keeps)
      failures.push(`[order-sync] refresh ${status}: session kept=${kept}, want ${keeps}`);
  }
  await phone.ctx.close();
  await desktop.ctx.close();
  return failures;
}

// Regression: logging an inventory value while the initial cloud pull is still
// in flight must NOT be lost. The pull is mocked to be slow and to carry the
// pre-save cloud state; the just-logged value has to survive the landing pull
// AND get pushed to the cloud. Guards the supabase-sync write-during-pull race
// that made "I logged a value and it didn't save" happen.
async function runSyncRaceTest(browser) {
  const failures = [];
  const today = new Date().toLocaleDateString('en-CA');
  // Cloud already holds a DIFFERENT snapshot for today, so a naive pull would
  // stomp the local edit back to $800.
  const cloud = {
    vpc_inv_snapshots_v1: {
      value: [
        {
          id: 'cloud1',
          date: today,
          label: 'from cloud',
          singles: { value: 800, cost: 0 },
          slabs: { value: 0, cost: 0 },
          sealed: { value: 0, cost: 0 },
          value: 800,
          cost: 0,
          units: 0,
          taken: new Date().toISOString(),
        },
      ],
      updated_at: new Date().toISOString(),
    },
  };
  let pushedSnapshots = null;

  const ctx = await browser.newContext({ serviceWorkers: 'block' });
  await installFakeSupabase(ctx, cloud, {
    getDelay: 1200,
    onWrite: (key, value) => {
      if (key === 'vpc_inv_snapshots_v1') pushedSnapshots = value;
    },
  });

  const errs = [];
  const pg = await ctx.newPage();
  pg.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
  pg.on('dialog', (d) => d.accept());
  await pg.goto(BASE + 'inventory.html', { waitUntil: 'domcontentloaded', timeout: 15000 });
  // Act WHILE the initial pull is still in flight: log a $1110 value.
  await pg.waitForTimeout(150);
  await pg.evaluate(() => openSnapModal());
  await pg.fill('#sn-singles', '999');
  await pg.fill('#sn-slabs', '111');
  await pg.fill('#sn-sealed', '0');
  await pg.click('button.btn-primary:has-text("Save")');
  // Let the slow pull land (~1200ms) and the debounced push fire (~800ms).
  await pg.waitForTimeout(1800);
  const totals = await pg.evaluate(() =>
    JSON.parse(localStorage.getItem('vpc_inv_snapshots_v1') || '[]').map((s) => s.value)
  );
  if (!totals.includes(1110))
    errs.push(`logged value lost after pull landed (local totals: ${JSON.stringify(totals)})`);
  if (!pushedSnapshots || !pushedSnapshots.some((s) => s.value === 1110))
    errs.push(
      `logged value never pushed to cloud (pushed: ${JSON.stringify(
        (pushedSnapshots || []).map((s) => s.value)
      )})`
    );
  for (const e of errs) failures.push(`[sync-race] inventory snapshot: ${e}`);
  await pg.close();
  await ctx.close();
  return failures;
}

(async () => {
  fs.rmSync(SHOTS, { recursive: true, force: true });
  const server = await startServer();
  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });

  const profiles = [
    { name: 'desktop-fresh', viewport: { width: 1360, height: 900 }, mobile: false, seeded: false },
    { name: 'desktop-seeded', viewport: { width: 1360, height: 900 }, mobile: false, seeded: true },
    {
      name: 'desktop-empty',
      viewport: { width: 1360, height: 900 },
      mobile: false,
      seeded: 'empty',
    },
    { name: 'mobile-fresh', viewport: { width: 375, height: 812 }, mobile: true, seeded: false },
    { name: 'mobile-seeded', viewport: { width: 375, height: 812 }, mobile: true, seeded: true },
  ];

  let allFailures = [];
  for (const profile of profiles) {
    const failures = await runProfile(browser, profile);
    console.log(`${failures.length ? '✗' : '✓'} ${profile.name} (${failures.length} failure(s))`);
    allFailures = allFailures.concat(failures);
  }

  const multiFailures = await runMultiDeviceSyncTest(browser);
  console.log(
    `${multiFailures.length ? '✗' : '✓'} multi-device-sync (${multiFailures.length} failure(s))`
  );
  allFailures = allFailures.concat(multiFailures);

  const orderFailures = await runOrderSyncTest(browser);
  console.log(
    `${orderFailures.length ? '✗' : '✓'} order-sync (${orderFailures.length} failure(s))`
  );
  allFailures = allFailures.concat(orderFailures);

  const raceFailures = await runSyncRaceTest(browser);
  console.log(
    `${raceFailures.length ? '✗' : '✓'} sync-write-race (${raceFailures.length} failure(s))`
  );
  allFailures = allFailures.concat(raceFailures);

  await browser.close();
  server.close();

  if (allFailures.length) {
    console.error(`\nFAILURES (${allFailures.length}):`);
    for (const f of allFailures) console.error('  ' + f);
    process.exit(1);
  }
  console.log('\nAll pages clean across all profiles.');
})();
