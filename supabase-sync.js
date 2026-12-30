/**
 * supabase-sync.js v3
 * Auth + cloud sync for Business Command Center
 *
 * Strategy:
 *  - Supabase Auth (email/password) gates all data access
 *  - Session stored in localStorage, auto-refreshed when near expiry
 *  - localStorage is the primary read source (instant); Supabase is the persistence layer
 *  - Every localStorage write auto-pushes to Supabase (monkey-patched setItem)
 *  - On every page load, on focus and every 90s: pull from Supabase → re-render
 *  - Offline: works on localStorage, queues pushes for next online moment
 *
 * Several devices, one account — nothing is overwritten blindly:
 *  - For each key this device remembers the last version it agreed on with
 *    the cloud: `${key}__base` (the value) and `${key}__ver` (the row's
 *    updated_at, used as an opaque version tag — never compared as a time,
 *    so a device whose clock is off can't win or lose because of it).
 *  - A push only lands if the cloud row is still at `__ver` (conditional
 *    PATCH). If another device pushed in between, this device fetches the
 *    newer copy, merges (VPCUtil.merge3: both devices' adds, edits and
 *    deletes kept, record by record) and pushes the merge.
 *  - A pull takes the cloud copy outright unless this device has changes it
 *    hasn't pushed yet; then it merges the two the same way.
 */

'use strict';

const VPC_SUPABASE_URL = 'https://cqvnspbdfmgwcutezmqe.supabase.co';
const VPC_SUPABASE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNxdm5zcGJkZm1nd2N1dGV6bXFlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODA1NjI3MDUsImV4cCI6MjA5NjEzODcwNX0.0GGjc6i8VwgJgDUFNwcNzEy4r0_sAo57I5iMMPi7dII';
const SESSION_KEY = 'vpc_auth_session';

// All localStorage keys synced to the cloud.
// Supabase table: app_data (key TEXT, value JSONB, user_id UUID, updated_at TIMESTAMPTZ)
// Primary key: (key, user_id) — RLS ensures each user only sees their own rows.
const SYNC_KEYS = [
  // ── Sales & Orders ──────────────────────────────────────
  'vp_orders_v2',
  'vpc_order_products_v1', // saved products that prefill the order form

  // ── Goals ───────────────────────────────────────────────
  'goals_dashboard_v1',
  'vp_goals_v1', // legacy key — kept for backwards compatibility

  // ── Expenses ────────────────────────────────────────────
  'vpc_personal_expenses_v1',
  'vpc_recurring_expenses_v1',
  'vpc_expense_budget_v1',
  'vp_expenses_v1', // legacy key — still read by analytics/review

  // ── Events & Tables ─────────────────────────────────────
  'vpc_events_v1',
  'vpc_vendors_v1',
  'vpc_tables_v1',
  'vp_events_v1', // legacy key — still read by vault-pine page

  // ── Products: JetTags ───────────────────────────────────
  'vp_jettags_v1',
  'vp_jettags_restock_v1',
  'vp_jt_chars_v1', // user-added characters (name, initial qty, cost)
  'vp_jt_inventory_v1', // per-character purchased counts (drives low-stock alerts)

  // ── Products: Pins ──────────────────────────────────────
  'vp_pins_v1',
  'vp_pins_restock_v1',
  'vp_pin_chars_v1', // user-added characters (name, initial qty, cost)
  'vp_pin_inventory_v1', // per-character purchased counts (drives low-stock alerts)

  // ── Products: custom categories (user-created) ──────────
  'vpc_categories_v1', // category registry (name, unit, emoji, color)
  'vpc_cat_items_v1', // items across all custom categories (tagged catId)
  'vpc_cat_restocks_v1', // restock entries (tagged catId)
  'vpc_cat_sales_v1', // sales records (tagged catId)

  // ── Card Inventory (Singles / Slabs / Sealed) ───────────
  'vpc_card_inventory_v1',
  'vpc_inv_snapshots_v1', // dated value snapshots (taken after each show)

  // ── Content Planner ─────────────────────────────────────
  'vpc_content_v1',

  // ── Instagram Growth tracker ────────────────────────────
  'vpc_growth_v1',

  // ── Production / 3-D Printing ───────────────────────────
  'vpc_print_queue_v1',
  'vpc_inventory_v1',
  'vpc_printer_credits_v1',
  'riser_monthly_goal_v1',
  'riser_filament_v1',
  'vpc_costs_v1',

  // ── Financial Guru — Academy progress, net worth, income ─
  'vpc_guru_v1',
  'vpc_networth_v1',
  'vpc_income_v1',
  'vpc_ritual_v1',

  // ── Audit log ───────────────────────────────────────────
  'vpc_audit_log',

  // ── Upcoming Deliveries ──────────────────────────────────
  'vpc_pipeline_v1',
];

const LAST_SYNC_KEY = 'vpc_last_sync_at';
const PUSH_QUEUE_KEY = 'vpc_push_queue';
const BASE_SUFFIX = '__base'; // value last agreed with the cloud (JSON string)
const VER_SUFFIX = '__ver'; // cloud updated_at of that agreement (opaque tag)
// A key whose __ts is exactly '1' holds built-in starter data written on a
// device's first run (see util.js seedOrders, the pipeline seed). It is never
// "this device's changes": the cloud copy always replaces it.
const SEED_TS = '1';

// A phone can suspend a request so that it never finishes. Without a limit that
// one request would block every later sync until the page is reloaded.
const REQUEST_TIMEOUT_MS = 25_000;
async function fetchWithTimeout(url, opts = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...opts, signal: ctl.signal });
    // Read the body inside the limit too: it can stall as well.
    const body = await res.text();
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

// ── Auth ──────────────────────────────────────────────────────────────────────

const VpcAuth = {
  _cache: null,

  get() {
    if (this._cache) return this._cache;
    try {
      this._cache = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    } catch {}
    return this._cache;
  },

  save(session) {
    this._cache = session;
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  },

  clear() {
    this._cache = null;
    localStorage.removeItem(SESSION_KEY);
  },

  isValid(s) {
    return !!(s && s.access_token && s.expires_at > Date.now() + 120_000);
  },

  // One refresh at a time: a refresh token works once, so a second request
  // running alongside could be refused and sign this device out.
  refresh(s) {
    if (!this._refreshing) {
      this._refreshing = this._refresh(s).finally(() => (this._refreshing = null));
    }
    return this._refreshing;
  },

  async _refresh(s) {
    if (!s?.refresh_token) {
      this.clear();
      return null;
    }
    try {
      const res = await fetchWithTimeout(
        `${VPC_SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`,
        {
          method: 'POST',
          headers: { apikey: VPC_SUPABASE_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: s.refresh_token }),
        }
      );
      if (!res.ok) {
        // Only a refusal ends the session; a server hiccup is retried later.
        if ([400, 401, 403].includes(res.status)) this.clear();
        return null;
      }
      const d = JSON.parse(res.body);
      const refreshed = {
        access_token: d.access_token,
        refresh_token: d.refresh_token || s.refresh_token,
        expires_at: Date.now() + d.expires_in * 1000,
        user: d.user || s.user,
      };
      this.save(refreshed);
      return refreshed;
    } catch {
      return null;
    }
  },

  // Returns a valid session (refreshing if needed), or null. After null, get()
  // still returns the session if it just couldn't be refreshed right now (no
  // connection), and nothing if the user has to sign in again.
  async getValid() {
    const s = this.get();
    if (!s) return null;
    if (this.isValid(s)) return s;
    return await this.refresh(s);
  },

  async signOut() {
    const s = this.get();
    if (s?.access_token) {
      fetch(`${VPC_SUPABASE_URL}/auth/v1/logout`, {
        method: 'POST',
        headers: { apikey: VPC_SUPABASE_KEY, Authorization: `Bearer ${s.access_token}` },
      }).catch(() => {});
    }
    this.clear();
    sessionStorage.removeItem('vpc_authed');
    window.location.href = 'login.html';
  },
};

// ── Immediate auth guard ───────────────────────────────────────────────────────
// Runs synchronously when the script loads — before DOMContentLoaded — so that
// the PIN overlay from shared.js never appears on pages that need a redirect.

(function immediateAuthGuard() {
  const onLoginPage = window.location.pathname.endsWith('login.html');
  if (onLoginPage) return;

  const s = VpcAuth.get();
  if (!s) {
    // No session at all → redirect right now
    const here = encodeURIComponent(window.location.pathname + window.location.search);
    window.location.href = `login.html?redirect=${here}`;
    return;
  }

  // Session exists (may be near-expired but has a refresh token).
  // Pre-authorize the PIN session so shared.js won't show the overlay.
  sessionStorage.setItem('vpc_authed', JSON.stringify({ ts: Date.now() }));
})();

// ── REST helpers ──────────────────────────────────────────────────────────────

async function sbFetch(path, opts = {}) {
  const session = await VpcAuth.getValid();
  if (!session && !window.location.pathname.endsWith('login.html')) {
    if (VpcAuth.get()) throw new Error('Could not reach the server');
    window.location.href = 'login.html';
    throw new Error('Not authenticated');
  }
  const token = session?.access_token || VPC_SUPABASE_KEY;

  const res = await fetchWithTimeout(`${VPC_SUPABASE_URL}/rest/v1/${path}`, {
    ...opts,
    // Leaving the page or locking the phone: let the save finish anyway.
    // Browsers cap these requests at 64 KB; bigger ones are sent normally.
    keepalive: document.hidden && !!opts.body && new Blob([opts.body]).size < 60_000,
    headers: {
      apikey: VPC_SUPABASE_KEY,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(opts.headers || {}),
    },
  });
  if (!res.ok) {
    const e = new Error(`Supabase ${opts.method || 'GET'} ${path}: ${res.status} — ${res.body}`);
    e.status = res.status;
    throw e;
  }
  return res.body ? JSON.parse(res.body) : null;
}

async function sbUserId() {
  const session = await VpcAuth.getValid();
  if (!session?.user?.id) throw new Error('No authenticated user — cannot write');
  return session.user.id;
}

// A version tag for a new write that can't equal the one it replaces.
function nextVersion(prev) {
  let iso = new Date().toISOString();
  if (iso === prev) iso = new Date(Date.now() + 1).toISOString();
  return iso;
}

// Unconditional write — only for an explicit "Force Push" / backup restore.
async function sbUpsert(key, value) {
  const user_id = await sbUserId();
  return sbFetch('app_data', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({ key, value, user_id, updated_at: nextVersion() }),
  });
}

// Create the row; null if it already exists (another device made it first).
async function sbInsert(key, value) {
  const user_id = await sbUserId();
  try {
    const rows = await sbFetch('app_data', {
      method: 'POST',
      body: JSON.stringify({ key, value, user_id, updated_at: nextVersion() }),
    });
    return rows?.[0] || null;
  } catch (e) {
    if (e.status === 409) return null;
    throw e;
  }
}

// Update the row only if it is still at version `ver`; null if it moved on.
async function sbUpdateIfVersion(key, value, ver) {
  const user_id = await sbUserId();
  const q =
    `user_id=eq.${encodeURIComponent(user_id)}&key=eq.${encodeURIComponent(key)}` +
    `&updated_at=eq.${encodeURIComponent(ver)}`;
  const rows = await sbFetch(`app_data?${q}`, {
    method: 'PATCH',
    body: JSON.stringify({ value, updated_at: nextVersion(ver) }),
  });
  return rows?.[0] || null;
}

async function sbGetRow(key) {
  const rows = await sbFetch(
    `app_data?key=eq.${encodeURIComponent(key)}&select=key,value,updated_at`
  );
  return (rows || []).find((r) => r.key === key) || null;
}

async function sbFetchAll(keys) {
  const filter = keys?.length
    ? `?key=in.(${keys.map((k) => `"${k}"`).join(',')})&select=key,value,updated_at`
    : '?select=key,value,updated_at';
  return sbFetch(`app_data${filter}`);
}

// ── Push queue (offline support) ──────────────────────────────────────────────

function getPushQueue() {
  return JSON.parse(localStorage.getItem(PUSH_QUEUE_KEY) || '{}');
}
function queuePush(key) {
  const q = getPushQueue();
  q[key] = Date.now();
  localStorage.setItem(PUSH_QUEUE_KEY, JSON.stringify(q));
}
function dequeueKey(key) {
  const q = getPushQueue();
  delete q[key];
  localStorage.setItem(PUSH_QUEUE_KEY, JSON.stringify(q));
}

// ── VpcSync ───────────────────────────────────────────────────────────────────

const VpcSync = {
  _listeners: [],
  _status: 'idle',
  _pulling: false,
  // True ONLY for the synchronous moment a pull writes a cloud value back into
  // localStorage — never across the pull's network wait. The setItem
  // monkey-patch keys off this (not the whole-pull _pulling window) so that a
  // real user edit made while a pull is still in flight is stamped fresh and
  // pushed, instead of being mistaken for a cloud write, left un-pushed, and
  // then clobbered by the landing pull.
  _applyingRemote: false,

  // Write a cloud value into localStorage without re-queuing a push or bumping
  // the freshness stamp to "now" (the stamp mirrors the cloud's own time). The
  // two writes are synchronous, so no user edit can interleave inside the flag.
  _writeRemote(key, value, ts) {
    this._applyingRemote = true;
    try {
      localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
      localStorage.setItem(`${key}__ts`, String(ts));
    } finally {
      this._applyingRemote = false;
    }
  },

  onStatus(fn) {
    this._listeners.push(fn);
  },
  _emit(status, detail = '') {
    this._status = status;
    this._listeners.forEach((fn) => fn(status, detail));
    this._updateIndicator(status, detail);
  },

  // ── Per-key sync state ────────────────────────────────────────────────────
  _base(key) {
    return localStorage.getItem(key + BASE_SUFFIX);
  },
  _ver(key) {
    return localStorage.getItem(key + VER_SUFFIX);
  },
  // Record that this device and the cloud agree on `raw` at version `ver`.
  _agree(key, raw, ver) {
    try {
      localStorage.setItem(key + BASE_SUFFIX, raw);
    } catch (e) {
      // Storage full: drop the base rather than fail. Without it the next
      // merge for this key keeps both sides' records (nothing is lost; a
      // delete made elsewhere may come back once).
      localStorage.removeItem(key + BASE_SUFFIX);
    }
    localStorage.setItem(key + VER_SUFFIX, ver);
  },
  // Does this device hold changes to `key` the cloud hasn't seen?
  _dirty(key) {
    const local = localStorage.getItem(key);
    if (local === null) return false;
    if (localStorage.getItem(`${key}__ts`) === SEED_TS) return false;
    const base = this._base(key);
    if (base !== null) return local !== base;
    // Never agreed yet (first sync on this device, or data from before this
    // version): only an edit still waiting in the push queue counts.
    return key in getPushQueue();
  },
  _merge(key, cloudValue) {
    const parse = (raw) => {
      if (raw === null || raw === undefined) return undefined;
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    };
    return VPCUtil.merge3(parse(this._base(key)), parse(localStorage.getItem(key)), cloudValue);
  },
  _inflight: new Set(),
  _chains: new Map(),

  async pull() {
    this._emit('syncing', 'Pulling from cloud…');
    this._pulling = true;
    try {
      const rows = await sbFetchAll(SYNC_KEYS);
      let pulled = 0,
        merged = 0,
        skipped = 0;

      rows.forEach((row) => {
        const key = row.key;
        // A push for this key is running; it reconciles with the cloud itself.
        if (this._inflight.has(key)) return void skipped++;
        if (row.updated_at === this._ver(key)) return void skipped++; // nothing new
        const cloudRaw = JSON.stringify(row.value);
        if (!this._dirty(key)) {
          if (localStorage.getItem(key) !== cloudRaw) pulled++;
          this._writeRemote(key, cloudRaw, Date.now());
          this._agree(key, cloudRaw, row.updated_at);
          dequeueKey(key);
          return;
        }
        // Both this device and the cloud changed the key: keep both.
        const mergedRaw = JSON.stringify(this._merge(key, row.value));
        if (mergedRaw !== localStorage.getItem(key)) pulled++;
        this._writeRemote(key, mergedRaw, Date.now());
        this._agree(key, cloudRaw, row.updated_at);
        if (mergedRaw !== cloudRaw)
          queuePush(key); // send the merge back up
        else dequeueKey(key);
        merged++;
      });

      localStorage.setItem(LAST_SYNC_KEY, Date.now().toString());
      this._emit('synced', merged ? `Synced — merged ${merged}` : `Synced ${pulled} keys`);
      return { pulled, skipped, merged };
    } catch (e) {
      console.warn('[VpcSync] pull failed:', e.message);
      this._emit(navigator.onLine ? 'error' : 'offline', e.message);
      return { pulled: 0, skipped: 0, merged: 0 };
    } finally {
      this._pulling = false;
    }
  },

  // Pushes for one key run one at a time, in order.
  push(key) {
    if (!SYNC_KEYS.includes(key)) return Promise.resolve();
    const prev = this._chains.get(key) || Promise.resolve();
    const next = prev.then(() => this._push(key));
    this._chains.set(key, next);
    return next;
  },

  async _push(key) {
    if (localStorage.getItem(key) === null) return;
    if (!navigator.onLine) {
      queuePush(key);
      this._emit('offline', 'Queued (offline)');
      return;
    }
    this._inflight.add(key);
    let changedHere = false;
    try {
      // A few rounds: each lost race fetches the newer cloud copy and merges.
      for (let round = 0; round < 5; round++) {
        const raw = localStorage.getItem(key);
        if (raw === null) return;
        if (localStorage.getItem(`${key}__ts`) === SEED_TS && this._base(key) === null) {
          // Starter data: never pushed over a real cloud copy.
          const row = await sbGetRow(key);
          if (row) {
            const cloudRaw = JSON.stringify(row.value);
            this._writeRemote(key, cloudRaw, Date.now());
            this._agree(key, cloudRaw, row.updated_at);
            dequeueKey(key);
            changedHere = cloudRaw !== raw;
            return;
          }
        }
        if (raw === this._base(key)) return void dequeueKey(key); // cloud already has it
        let value;
        try {
          value = JSON.parse(raw);
        } catch {
          value = raw;
        }
        const ver = this._ver(key);
        const saved = ver ? await sbUpdateIfVersion(key, value, ver) : await sbInsert(key, value);
        if (saved) {
          this._agree(key, raw, saved.updated_at);
          // An edit made while the request was out stays queued for next time.
          if (localStorage.getItem(key) === raw) dequeueKey(key);
          this._emit('synced', `Saved ${key}`);
          return;
        }
        // Another device got there first — bring its copy in and merge.
        const row = await sbGetRow(key);
        if (!row) {
          localStorage.removeItem(key + VER_SUFFIX); // row gone: create it
          continue;
        }
        if (localStorage.getItem(key) !== raw) continue; // edited meanwhile: redo
        const mergedRaw = JSON.stringify(this._merge(key, row.value));
        if (mergedRaw !== raw) changedHere = true;
        this._writeRemote(key, mergedRaw, Date.now());
        this._agree(key, JSON.stringify(row.value), row.updated_at);
      }
      queuePush(key); // still racing after 5 rounds: retry on the next sync
      this._emit('error', `Could not save ${key}`);
    } catch (e) {
      console.warn('[VpcSync] push failed:', e.message);
      queuePush(key);
      this._emit(navigator.onLine ? 'error' : 'offline', e.message);
    } finally {
      this._inflight.delete(key);
      if (changedHere && typeof window.renderAll === 'function') window.renderAll();
    }
  },

  // Sends every key to the cloud. By default each key goes through the same
  // merge-safe push as everyday edits. { force: true } overwrites the cloud
  // with this device's copy — only for Back Office "Force Push" and restoring
  // a backup, where replacing the cloud is the point.
  async pushAll({ force = false } = {}) {
    this._emit('syncing', 'Uploading all data…');
    let ok = 0,
      failed = 0;
    for (const key of SYNC_KEYS) {
      const raw = localStorage.getItem(key);
      if (raw === null) continue;
      try {
        if (force) {
          let value;
          try {
            value = JSON.parse(raw);
          } catch {
            value = raw;
          }
          const rows = await sbUpsert(key, value);
          if (rows?.[0]) this._agree(key, raw, rows[0].updated_at);
          localStorage.setItem(`${key}__ts`, Date.now().toString());
          dequeueKey(key);
        } else {
          queuePush(key);
          await this.push(key);
          if (key in getPushQueue()) throw new Error('not saved');
        }
        ok++;
      } catch (e) {
        console.warn('[VpcSync] pushAll failed for', key, e.message);
        failed++;
      }
    }
    localStorage.setItem(LAST_SYNC_KEY, Date.now().toString());
    this._emit(failed === 0 ? 'synced' : 'error', `${ok} pushed, ${failed} failed`);
    return { ok, failed };
  },

  async flushQueue() {
    // The queue is a hint, not the truth: also send any key that differs from
    // what the cloud last agreed to, so a change that lost its place in the
    // queue can't stay on this device while it reports "Synced". The activity
    // log is left out: it is written on every action and isn't pushed for it.
    for (const key of SYNC_KEYS) {
      if (key !== 'vpc_audit_log' && this._dirty(key)) queuePush(key);
    }
    const keys = Object.keys(getPushQueue());
    for (const key of keys) await this.push(key);
  },

  // One sync at a time; a call while one runs shares its result. Redraws the
  // page itself when data arrived, so every caller ("Sync now" included) shows
  // it: the next sync would find nothing new and never draw it.
  sync() {
    if (this._syncing) return this._syncing;
    this._syncing = (async () => {
      try {
        const result = await this.pull();
        if (result.pulled > 0 && typeof window.renderAll === 'function') {
          try {
            window.renderAll();
          } catch (e) {
            console.error('[VpcSync] redraw failed:', e); // still send what's waiting
          }
        }
        await this.flushQueue();
        return result;
      } finally {
        this._syncing = null;
      }
    })();
    return this._syncing;
  },

  // ── UI ─────────────────────────────────────────────────────────────────────

  _labels: {
    syncing: 'Syncing…',
    synced: 'Synced',
    error: 'Sync error',
    offline: 'Offline',
    idle: 'Cloud sync',
  },
  label() {
    return this._labels[this._status] || this._labels.idle;
  },

  // The status dot and label live in the shared navigation (shared.js): the
  // dot is coloured by CSS from data-sync on <html>; labels are kept current.
  _updateIndicator(status) {
    document.documentElement.dataset.sync = this._labels[status] ? status : 'idle';
    const text = this.label();
    document.querySelectorAll('.vpc-sync-label').forEach((el) => (el.textContent = text));
  },
};

// Resolves once this page's first pull from the cloud has finished (or
// failed). A page that writes the moment it opens (Show Mode) waits for it,
// so a fresh tap can't make this device's copy look newer than changes from
// another device that the pull is still bringing down.
let _firstSyncDone;
VpcSync.ready = new Promise((resolve) => (_firstSyncDone = resolve));

// ── DOMContentLoaded ──────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {
  if (window.location.pathname.endsWith('login.html')) return;

  // Full session validation (refresh if near-expired)
  const session = await VpcAuth.getValid();
  if (!session && !VpcAuth.get()) {
    const here = encodeURIComponent(window.location.pathname + window.location.search);
    window.location.href = `login.html?redirect=${here}`;
    return;
  }

  // Pull latest cloud data; re-render if new data arrived (fixes blank-on-new-device bug)
  try {
    await VpcSync.sync();
  } finally {
    _firstSyncDone();
  }

  // Back online: pull first (another device may have moved on), then push.
  window.addEventListener('online', () => VpcSync.sync());

  // Another tab on this device saved or synced a key: redraw from storage so
  // this tab never shows — or saves on top of — an out-of-date copy.
  let _tabRefresh = null;
  window.addEventListener('storage', (e) => {
    if (!SYNC_KEYS.includes(e.key) || typeof window.renderAll !== 'function') return;
    clearTimeout(_tabRefresh);
    _tabRefresh = setTimeout(() => window.renderAll(), 150);
  });
  window.addEventListener('offline', () => VpcSync._emit('offline', 'No connection'));

  // ── Auto-refresh: keep an open tab current without a manual reload ──────────
  // Poll while the tab is visible (other devices/tabs may have pushed new data),
  // and sync immediately whenever the tab regains focus or the day rolls over.
  const AUTO_SYNC_MS = 90_000;
  let _autoSyncTimer = null;
  const _loadDateStr = new Date().toDateString();

  async function autoSync() {
    if (document.hidden) return;
    // "Today"/"this month" are computed once at page load — if the calendar
    // day has rolled over while this tab sat open, reload so date-driven
    // charts (e.g. Monthly Revenue) pick up the new month/day correctly.
    if (new Date().toDateString() !== _loadDateStr) {
      window.location.reload();
      return;
    }
    await VpcSync.sync();
  }

  function startAutoSync() {
    clearInterval(_autoSyncTimer);
    _autoSyncTimer = setInterval(autoSync, AUTO_SYNC_MS);
  }
  startAutoSync();

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) autoSync();
  });
});

// ── localStorage monkey-patch ─────────────────────────────────────────────────
// Auto-push to Supabase on every write to a tracked key.

(function () {
  const _setItem = localStorage.setItem.bind(localStorage);
  const _syncTimers = new Map();

  localStorage.setItem = function (key, value) {
    _setItem(key, value);
    // Skip only writes the sync layer itself is landing (_applyingRemote), NOT
    // every write during a pull's network wait — a user edit made then is real
    // and must still be stamped and pushed, or it gets dropped and overwritten
    // when the pull lands (the "logged a value and it didn't save" bug).
    if (!SYNC_KEYS.includes(key) || VpcSync._applyingRemote) return;
    // Stamp the freshness marker synchronously on every user write. The push to
    // the cloud is debounced (~800ms), so without this an autoSync/visibility
    // pull firing in that window would see a stale __ts, judge local as older
    // than the cloud, and overwrite the just-made edit — making new events,
    // tables, or edits vanish from the view until a manual refresh.
    _setItem(`${key}__ts`, Date.now().toString());
    // Mark the key as changed on this device right away (survives a reload or
    // going offline before the debounced push fires).
    queuePush(key);
    clearTimeout(_syncTimers.get(key));
    _syncTimers.set(
      key,
      setTimeout(() => {
        _syncTimers.delete(key);
        VpcSync.push(key);
      }, 800)
    );
  };

  // Phone locked, app switched or page closed: send waiting saves now. The
  // debounce timer may not run again until the app is next opened.
  const flushWaiting = () => {
    for (const [key, timer] of _syncTimers) {
      clearTimeout(timer);
      VpcSync.push(key);
    }
    _syncTimers.clear();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flushWaiting();
  });
  window.addEventListener('pagehide', flushWaiting);
})();

// ── Exports ───────────────────────────────────────────────────────────────────
// SYNC_KEYS is exposed so Backup & Restore (vault-pine-collective.html) exports
// exactly the set of keys the cloud tracks — one list, no drift.
VpcSync.SYNC_KEYS = SYNC_KEYS;
window.VpcSync = VpcSync;
window.VpcAuth = VpcAuth;
