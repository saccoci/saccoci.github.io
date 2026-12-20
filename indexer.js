// Nostrcoin Indexer Node v0.2.0 – Persistent Subscriptions + Rules v2
//
// New in 0.2.0
//   - Every event's id AND signature are verified on ingest (nostr-tools).
//   - Rules v2 support (inactive until V2_ACTIVATION_EPOCH is set in
//     nostrcoin-validator.js): epoch closure, lowest-id block winner, checkpoint.
//   - /balance reports confirmed + pending balance and the account's next seq.
//   - New endpoints: /ledger, /checkpoint. /stats gains rules + state hash.
//
// With V2_ACTIVATION_EPOCH = null this behaves like 0.1.0 (rules v1).
const http = require('http');
const { WebSocket } = require('ws');
const validator = require('./nostrcoin-validator.js');
const Database = require('better-sqlite3');
const { verifyEvent } = require('nostr-tools/pure');
const fs = require('fs');

const { NOSTRCOIN } = validator;

// Configuration
const CONFIG = {
  port: 3000,
  relays: [
    'wss://relay.damus.io',
    'wss://relay.nostr.band',
    'wss://nostr.mom',
    'wss://relay.primal.net',
    'wss://nos.lol',
    'wss://relay.snort.social',
    'wss://offchain.pub'
  ],
  eventKinds: [NOSTRCOIN.KIND_MINING, NOSTRCOIN.KIND_TRANSFER],
  // How far back to subscribe from on first connect — covers any gap while disconnected
  subscribeBackSecs: 3600,
  // Reconnect backoff: starts at 5s, doubles up to 5 min
  reconnectBaseMs: 5000,
  reconnectMaxMs: 300000,
  // Periodic deep catchup — belt-and-suspenders against relay gaps
  deepCatchupIntervalMs: 600000, // every 10 min
  deepCatchupWindowSecs: 1800,   // look back 30 min
  dbPath: './nostrcoin.db',
  checkpointFile: './checkpoint.json',
  peerIndexers: [
    // 'https://another-indexer.com',
  ],
  syncInterval: 30000,
  // Rules v2 operational settings
  catchupMs: 15 * 60 * 1000,      // after downtime, epochs that closed while offline stay open this long
  heartbeatMs: 30000,             // how often we record "I'm alive" (drives the catch-up window)
  maxTransfersPerSenderPerEpoch: 20,
  verifySignatures: true,
  now: () => Date.now()           // injectable for tests
};

let events = [];
let idSet = new Set();
let blockByEpoch = new Map();     // epoch -> the stored block for that epoch
let xferCount = new Map();        // "epoch:sender" -> stored transfer count
let db;
let stateVersion = 0;
let stateCache = { key: null };
let ledgerCache = { key: null };
let frozenCheckpoint = null;
let catchup = { fromMs: null, untilMs: null };
const rejected = {};              // reason -> count (since start)

const now = () => CONFIG.now();
const epochOf = e => validator.getEpoch(e.created_at * 1000);
const relayConnections = new Map(); // relayUrl -> { ws, reconnectMs, pingInterval }
const relayLastSeen = {};

// ── Database ──────────────────────────────────────────────────────────────────

function initDatabase() {
  db = new Database(CONFIG.dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      kind INTEGER NOT NULL,
      pubkey TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      content TEXT,
      tags TEXT NOT NULL,
      sig TEXT NOT NULL,
      first_seen INTEGER NOT NULL,
      source_relay TEXT,
      epoch INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_kind       ON events(kind);
    CREATE INDEX IF NOT EXISTS idx_pubkey     ON events(pubkey);
    CREATE INDEX IF NOT EXISTS idx_created_at ON events(created_at);
    CREATE INDEX IF NOT EXISTS idx_epoch      ON events(epoch);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  `);
  console.log('✓ Database initialized');
}
function metaGet(k) {
  const r = db.prepare('SELECT value FROM meta WHERE key = ?').get(k);
  return r ? r.value : null;
}
function metaSet(k, v) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));
}

function indexEvent(ev) {
  events.push(ev);
  idSet.add(ev.id);
  if (ev.kind === NOSTRCOIN.KIND_MINING) blockByEpoch.set(epochOf(ev), ev);
  else {
    const k = epochOf(ev) + ':' + ev.pubkey;
    xferCount.set(k, (xferCount.get(k) || 0) + 1);
  }
}
function unindexEvent(ev) {
  events = events.filter(e => e.id !== ev.id);
  idSet.delete(ev.id);
  if (ev.kind === NOSTRCOIN.KIND_MINING) {
    const cur = blockByEpoch.get(epochOf(ev));
    if (cur && cur.id === ev.id) blockByEpoch.delete(epochOf(ev));
  } else {
    const k = epochOf(ev) + ':' + ev.pubkey;
    xferCount.set(k, Math.max(0, (xferCount.get(k) || 1) - 1));
  }
}
function bump() { stateVersion++; }

function loadEventsFromDB() {
  const rows = db.prepare('SELECT * FROM events ORDER BY created_at ASC').all();
  events = []; idSet = new Set(); blockByEpoch = new Map(); xferCount = new Map();
  for (const row of rows) {
    indexEvent({
      id: row.id, kind: row.kind, pubkey: row.pubkey, created_at: row.created_at,
      content: row.content, tags: JSON.parse(row.tags), sig: row.sig
    });
  }
  bump();
  console.log(`✓ Loaded ${events.length} events from database`);
}

function saveEventToDB(event, sourceRelay) {
  try {
    const epoch = event.kind === NOSTRCOIN.KIND_MINING ? epochOf(event) : null;
    db.prepare(`
      INSERT OR IGNORE INTO events
      (id, kind, pubkey, created_at, content, tags, sig, first_seen, source_relay, epoch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.id, event.kind, event.pubkey, event.created_at,
      event.content || '', JSON.stringify(event.tags), event.sig,
      Math.floor(now() / 1000), sourceRelay, epoch
    );
    return true;
  } catch (err) {
    console.error('Error saving event to DB:', err.message);
    return false;
  }
}

// ── Checkpoint (rules v2) ─────────────────────────────────────────────────────

function loadCheckpointFile() {
  try {
    const cp = JSON.parse(fs.readFileSync(CONFIG.checkpointFile, 'utf8'));
    if (validator.verifyCheckpoint(cp) && cp.throughEpoch === NOSTRCOIN.V2_ACTIVATION_EPOCH - 1) return cp;
    console.warn(`⚠️  ${CONFIG.checkpointFile} ignored: hash invalid or wrong epoch (need throughEpoch ${NOSTRCOIN.V2_ACTIVATION_EPOCH - 1})`);
  } catch (e) { /* no file */ }
  return null;
}

/** Freeze pre-v2 history into the checkpoint once its epoch has closed. Returns it, or null if not yet. */
function ensureCheckpoint() {
  if (!validator.v2Active()) return null;
  if (frozenCheckpoint) return frozenCheckpoint;
  const ACT = NOSTRCOIN.V2_ACTIVATION_EPOCH;
  const file = loadCheckpointFile();
  if (file) {
    frozenCheckpoint = file;
    const derived = validator.makeCheckpoint(events, ACT - 1);
    if (derived.hash !== file.hash) {
      console.warn(`⚠️  checkpoint.json (${file.hash.slice(0, 12)}…) differs from this indexer's own history (${derived.hash.slice(0, 12)}…). ` +
        'Using the file. If this is unexpected, compare hashes with another indexer before trusting either.');
    } else console.log(`✓ Checkpoint loaded (${file.hash.slice(0, 12)}…) and matches local history`);
    bump();
    return frozenCheckpoint;
  }
  if (now() >= validator.epochCloseMs(ACT - 1)) {
    frozenCheckpoint = validator.makeCheckpoint(events, ACT - 1);
    fs.writeFileSync(CONFIG.checkpointFile, JSON.stringify(frozenCheckpoint, null, 2));
    console.log(`🧊 Pre-v2 history frozen at epoch ${ACT - 1}: hash ${frozenCheckpoint.hash}`);
    console.log(`   Saved to ${CONFIG.checkpointFile}. Compare this hash with other indexers / publish it.`);
    bump();
    return frozenCheckpoint;
  }
  return null;
}
function getCheckpoint() {
  return ensureCheckpoint() || validator.makeCheckpoint(events, NOSTRCOIN.V2_ACTIVATION_EPOCH - 1);
}

// ── Derived state (cached per change / epoch close) ──────────────────────────

function getStates() {
  const key = `${stateVersion}:${validator.v2Active()}:${validator.v2Active() ? validator.lastClosedEpoch(now()) : 0}`;
  if (stateCache.key === key) return stateCache;
  const out = { key };
  if (!validator.v2Active()) {
    const r = validator.computeBalances(events);
    out.rules = 'v1';
    out.confirmed = out.pending = r;
  } else {
    const cp = getCheckpoint();
    const lc = Math.max(validator.lastClosedEpoch(now()), cp.throughEpoch);
    out.rules = 'v2';
    out.checkpoint = cp;
    out.confirmed = validator.computeStateV2(events, { checkpoint: cp, throughEpoch: lc });
    out.pending = validator.computeStateV2(events, { checkpoint: cp });
  }
  stateCache = out;
  return out;
}
function getLedger() {
  const st = getStates();
  if (ledgerCache.key === st.key) return ledgerCache;
  const opts = validator.v2Active()
    ? { checkpoint: st.checkpoint, throughEpoch: Math.max(validator.lastClosedEpoch(now()), st.checkpoint.throughEpoch) }
    : {};
  ledgerCache = Object.assign({ key: st.key }, validator.buildLedger(events, opts));
  return ledgerCache;
}

// ── Event handling ────────────────────────────────────────────────────────────

function reject(reason) {
  rejected[reason] = (rejected[reason] || 0) + 1;
  return false;
}

function handleEvent(event, source) {
  // Skip if we already have this exact event
  if (!event || idSet.has(event.id)) return false;

  // Cheap checks first: structure, id, protocol tag, and the v2 time rules
  const adm = validator.checkAdmission(event, now(), { catchupFromMs: catchup.fromMs, catchupUntilMs: catchup.untilMs });
  if (!adm.ok) {
    const quiet = adm.reason === 'epoch is closed' || adm.reason === 'pre-v2 history is frozen' || adm.reason === 'missing protocol tag';
    if (!quiet) console.log(`  ✗ Rejected (${adm.reason}) kind ${event.kind} ${String(event.pubkey).slice(0, 8)}…`);
    return reject(adm.reason);
  }
  // Signature (expensive, so only for events we don't already hold)
  if (CONFIG.verifySignatures && !verifyEvent({
    id: event.id, pubkey: event.pubkey, created_at: event.created_at, kind: event.kind,
    tags: event.tags, content: event.content === undefined || event.content === null ? '' : event.content, sig: event.sig
  })) {
    console.log(`  ✗ Rejected (bad signature) kind ${event.kind} ${String(event.pubkey).slice(0, 8)}…`);
    return reject('bad signature');
  }

  const src = source.startsWith('peer:') ? source.replace('peer:', '📡 ') : source;
  console.log(`  → New event from ${src} – kind ${event.kind} – ${event.pubkey.slice(0, 8)}...`);

  const epoch = adm.epoch;

  if (event.kind === NOSTRCOIN.KIND_MINING) {
    return adm.v2 ? handleBlockV2(event, source, epoch) : handleBlockV1(event, source, epoch);
  }

  // Transfer
  if (adm.v2) {
    const cnt = xferCount.get(epoch + ':' + event.pubkey) || 0;
    if (cnt >= CONFIG.maxTransfersPerSenderPerEpoch) {
      console.log('     ✗ Too many transfer candidates from this sender this epoch');
      return reject('too many transfers');
    }
  }
  console.log(`     ✓ Transfer accepted${adm.v2 ? ` (seq ${adm.parsed.seq}, settles when epoch ${epoch} closes)` : ''}`);
  indexEvent(event); saveEventToDB(event, source); bump();
  return true;
}

function replaceBlock(existing, event, source) {
  unindexEvent(existing);
  db.prepare('DELETE FROM events WHERE id = ?').run(existing.id);
  indexEvent(event);
  saveEventToDB(event, source);
  bump();
}

// v2: best (lowest) id wins; replacement allowed only while the epoch is open (admission enforces that)
function handleBlockV2(event, source, epoch) {
  const existing = blockByEpoch.get(epoch);
  if (existing) {
    if (event.id < existing.id) {
      console.log(`     ✓ Better hash for epoch ${epoch} – replacing candidate (${existing.id.slice(0, 10)}… → ${event.id.slice(0, 10)}…)`);
      replaceBlock(existing, event, source);
      return 'replaced';
    }
    console.log(`     Rejected (existing candidate has a lower id) for epoch ${epoch}`);
    return reject('worse candidate');
  }
  console.log(`     ✓ Block candidate for epoch ${epoch} (confirms when the epoch closes)`);
  indexEvent(event); saveEventToDB(event, source); bump();
  return true;
}

// v1: unchanged behaviour (earliest timestamp wins)
function handleBlockV1(event, source, epoch) {
  const existing = blockByEpoch.get(epoch);
  if (existing) {
    if (event.created_at < existing.created_at) {
      console.log(`     Replacing old block for epoch ${epoch}`);
      replaceBlock(existing, event, source);
      return 'replaced';
    }
    if (event.created_at === existing.created_at && event.id < existing.id) {
      console.log(`     Replacing old block (tie-breaker) for epoch ${epoch}`);
      replaceBlock(existing, event, source);
      return 'replaced';
    }
    console.log(`     Rejected (existing block better) for epoch ${epoch}`);
    return reject('existing block better');
  }
  const v = validator.validateMiningEvent(event, events);
  if (v.valid) {
    console.log(`     ✓ Valid mining! Epoch ${epoch}`);
    indexEvent(event); saveEventToDB(event, source); bump();
    return true;
  }
  console.log(`     ✗ Invalid: ${v.reason}`);
  return reject(v.reason);
}

// ── Persistent relay subscriptions ───────────────────────────────────────────
// Each relay gets its own persistent WebSocket with automatic reconnection.
// On (re)connect we subscribe from (lastSeen - buffer) so no event slips
// through the gap while we were disconnected.

let initialSince = null;

function connectRelay(relayUrl) {
  const existing = relayConnections.get(relayUrl);
  if (existing && existing.ws &&
      (existing.ws.readyState === WebSocket.CONNECTING ||
       existing.ws.readyState === WebSocket.OPEN)) {
    return;
  }

  const state = relayConnections.get(relayUrl) || { reconnectMs: CONFIG.reconnectBaseMs };
  relayConnections.set(relayUrl, state);

  console.log(`🔌 Connecting to ${relayUrl}...`);
  const ws = new WebSocket(relayUrl);
  state.ws = ws;

  ws.on('open', () => {
    console.log(`✓ Connected: ${relayUrl}`);
    state.reconnectMs = CONFIG.reconnectBaseMs;

    const sinceBase = relayLastSeen[relayUrl]
      ? relayLastSeen[relayUrl] - 60
      : (initialSince !== null ? initialSince : Math.floor(now() / 1000) - CONFIG.subscribeBackSecs);

    ws.send(JSON.stringify(['REQ', 'nstc-' + Date.now(), { kinds: CONFIG.eventKinds, since: sinceBase }]));

    if (state.pingInterval) clearInterval(state.pingInterval);
    state.pingInterval = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 30000);
  });

  ws.on('message', data => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg[0] === 'EVENT' && msg[2]) {
        const event = msg[2];
        if (!relayLastSeen[relayUrl] || event.created_at > relayLastSeen[relayUrl]) {
          relayLastSeen[relayUrl] = event.created_at;
        }
        handleEvent(event, relayUrl);
      }
      if (msg[0] === 'EOSE') console.log(`  📬 Caught up on stored events from ${relayUrl}`);
      if (msg[0] === 'NOTICE') console.log(`  📢 Notice from ${relayUrl}: ${msg[1]}`);
    } catch (e) { /* ignore parse errors */ }
  });

  ws.on('error', err => console.log(`⚠️  Error on ${relayUrl}: ${err.message}`));

  ws.on('close', (code) => {
    if (state.pingInterval) { clearInterval(state.pingInterval); state.pingInterval = null; }
    console.log(`🔴 Disconnected from ${relayUrl} (code ${code}) — reconnecting in ${state.reconnectMs / 1000}s`);
    setTimeout(() => {
      state.reconnectMs = Math.min(state.reconnectMs * 2, CONFIG.reconnectMaxMs);
      connectRelay(relayUrl);
    }, state.reconnectMs);
  });
}

function connectAllRelays() {
  console.log(`\n📡 Opening persistent subscriptions to ${CONFIG.relays.length} relays...`);
  CONFIG.relays.forEach(connectRelay);
}

// ── Deep catchup (belt-and-suspenders) ───────────────────────────────────────

async function deepCatchup() {
  const since = Math.floor(now() / 1000) - CONFIG.deepCatchupWindowSecs;
  console.log(`\n🔭 Deep catchup sweep (last ${CONFIG.deepCatchupWindowSecs / 60} min)...`);

  const promises = CONFIG.relays.map(relayUrl => new Promise(resolve => {
    const ws = new WebSocket(relayUrl);
    const found = [];
    let done = false;
    const finish = () => { if (!done) { done = true; try { ws.close(); } catch (e) {} resolve(found); } };
    ws.on('open', () => {
      ws.send(JSON.stringify(['REQ', 'catchup-' + Date.now(), { kinds: CONFIG.eventKinds, since }]));
      setTimeout(finish, 10000);
    });
    ws.on('message', data => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg[0] === 'EVENT' && msg[2]) found.push(msg[2]);
        if (msg[0] === 'EOSE') finish();
      } catch (e) {}
    });
    ws.on('error', finish);
    ws.on('close', finish);
  }));

  const results = await Promise.allSettled(promises);
  let recovered = 0;
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      r.value.forEach(ev => { if (handleEvent(ev, CONFIG.relays[i])) recovered++; });
    }
  });
  console.log(recovered > 0 ? `  ✅ Deep catchup recovered ${recovered} event(s)` : '  ✓ Deep catchup: nothing missed');
}

// ── Peer sync ─────────────────────────────────────────────────────────────────

async function syncWithPeers() {
  if (CONFIG.peerIndexers.length === 0) return;
  console.log(`\n🔄 Syncing with ${CONFIG.peerIndexers.length} peer indexer(s)...`);
  for (const peerUrl of CONFIG.peerIndexers) {
    try {
      const response = await fetch(`${peerUrl}/export`, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) { console.log(`  ✗ ${peerUrl}: HTTP ${response.status}`); continue; }
      const data = await response.json();
      let newFromPeer = 0, conflicts = 0;
      for (const ev of (data.events || [])) {
        const r = handleEvent(ev, `peer:${peerUrl}`);
        if (r === true) newFromPeer++;
        if (r === 'replaced') conflicts++;
      }
      console.log(`  ✓ ${peerUrl}: ${newFromPeer} new, ${conflicts} conflicts resolved`);
    } catch (err) {
      console.log(`  ✗ ${peerUrl}: ${err.message}`);
    }
  }
}

// ── HTTP API ──────────────────────────────────────────────────────────────────

function sendJson(res, obj, code = 200) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function route(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return; }

  const url = new URL(req.url, `http://${req.headers.host}`);

  try {
    if (url.pathname.startsWith('/balance/')) {
      const pubkey = url.pathname.split('/')[2];
      const st = getStates();
      const balance = st.confirmed.balances[pubkey] || 0;
      const body = { pubkey, balance, timestamp: now(), rules: st.rules };
      if (st.rules === 'v2') {
        const pend = st.pending.balances[pubkey] || 0;
        body.pending = Math.round((pend - balance) * 1e8) / 1e8;
        body.nextSeq = st.confirmed.nextSeq[pubkey] || 0;
        body.nextSeqPending = st.pending.nextSeq[pubkey] || 0;
      }
      return sendJson(res, body);
    }

    if (url.pathname.startsWith('/history/')) {
      const pubkey = url.pathname.split('/')[2];
      const opts = validator.v2Active() ? { checkpoint: getCheckpoint() } : {};
      return sendJson(res, { pubkey, history: validator.getHistory(pubkey, events, opts), timestamp: now() });
    }

    if (url.pathname === '/stats') {
      const st = getStates();
      const holders = Object.values(st.confirmed.balances).filter(b => b > 0).length;
      const body = {
        totalSupply: st.confirmed.totalSupply || 0,
        uniqueHolders: holders,
        totalEvents: events.length,
        currentEpoch: validator.getEpoch(now()),
        connectedRelays: CONFIG.relays.length,
        activeRelays: [...relayConnections.values()].filter(s => s.ws && s.ws.readyState === WebSocket.OPEN).length,
        peerIndexers: CONFIG.peerIndexers.length,
        rules: validator.rulesInfo(),
        rulesVersion: st.rules,
        rejected,
        timestamp: now()
      };
      if (st.rules === 'v2') {
        body.finalizedThroughEpoch = st.confirmed.throughEpoch;
        body.stateHash = st.confirmed.stateHash;
        body.checkpoint = frozenCheckpoint
          ? { frozen: true, throughEpoch: frozenCheckpoint.throughEpoch, hash: frozenCheckpoint.hash }
          : { frozen: false, throughEpoch: st.checkpoint.throughEpoch, hash: st.checkpoint.hash };
      }
      return sendJson(res, body);
    }

    if (url.pathname === '/events') {
      return sendJson(res, {
        events: events.map(e => ({
          id: e.id, kind: e.kind, pubkey: e.pubkey, created_at: e.created_at, tags: e.tags,
          epoch: e.kind === NOSTRCOIN.KIND_MINING ? epochOf(e) : undefined
        })),
        total: events.length
      });
    }

    // Everything that moved a balance, oldest first (the explorer/stats pages use this)
    if (url.pathname === '/ledger') {
      const l = getLedger();
      return sendJson(res, {
        rules: l.rules, totalSupply: l.totalSupply, balances: l.balances,
        throughEpoch: l.throughEpoch, stateHash: l.stateHash,
        entries: l.entries, timestamp: now()
      });
    }

    if (url.pathname === '/checkpoint') {
      if (!validator.v2Active()) return sendJson(res, { rules: 'v1', checkpoint: null });
      const cp = getCheckpoint();
      return sendJson(res, { frozen: !!frozenCheckpoint, checkpoint: cp });
    }

    // Export all events (for peer sync and reconciliation)
    if (url.pathname === '/export') {
      return sendJson(res, { events, total: events.length, exportedAt: now() });
    }

    if (url.pathname === '/db-stats') {
      const total = db.prepare('SELECT COUNT(*) as c FROM events').get();
      const oldest = db.prepare('SELECT MIN(created_at) as t FROM events').get();
      const newest = db.prepare('SELECT MAX(created_at) as t FROM events').get();
      let size = null;
      try { size = fs.statSync(CONFIG.dbPath).size; } catch (e) {}
      return sendJson(res, {
        totalStoredEvents: total.c, oldestEventTime: oldest.t, newestEventTime: newest.t, databaseSize: size
      });
    }

    if (url.pathname === '/peers') {
      return sendJson(res, { peers: CONFIG.peerIndexers, totalPeers: CONFIG.peerIndexers.length });
    }

    // Relay connection status — useful for debugging
    if (url.pathname === '/relay-status') {
      const states = ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'];
      return sendJson(res, {
        relays: CONFIG.relays.map(u => ({
          url: u,
          state: relayConnections.has(u) ? (states[(relayConnections.get(u).ws || {}).readyState] || 'UNKNOWN') : 'NOT_STARTED',
          lastSeen: relayLastSeen[u] ? new Date(relayLastSeen[u] * 1000).toISOString() : null
        })),
        timestamp: now()
      });
    }

    sendJson(res, { error: 'Not found' }, 404);
  } catch (err) {
    console.error('Request error:', err);
    sendJson(res, { error: 'Internal error' }, 500);
  }
}

const server = http.createServer(route);

// ── Start ─────────────────────────────────────────────────────────────────────

function computeCatchup() {
  let lastAlive = Number(metaGet('heartbeat_ms')) || null;
  if (!lastAlive && events.length) lastAlive = Math.max(...events.map(e => e.created_at)) * 1000;
  if (!lastAlive) lastAlive = NOSTRCOIN.GENESIS_TIME;
  catchup = { fromMs: lastAlive, untilMs: now() + CONFIG.catchupMs };
  // Resume relay subscriptions from just before we went offline (capped at 7 days)
  const floor = Math.floor(now() / 1000) - 7 * 86400;
  initialSince = Math.max(floor, Math.min(Math.floor(now() / 1000) - CONFIG.subscribeBackSecs, Math.floor(lastAlive / 1000) - 300));
  return lastAlive;
}

async function start() {
  console.log('Nostrcoin Indexer v0.2.0 – Persistent Subscriptions + Rules v2');
  console.log('===============================================================\n');

  initDatabase();
  loadEventsFromDB();

  const lastAlive = computeCatchup();
  if (validator.v2Active()) {
    const ACT = NOSTRCOIN.V2_ACTIVATION_EPOCH;
    console.log(`Rules v2: activation epoch ${ACT} (starts ${new Date(validator.epochStartMs(ACT)).toISOString()}); current epoch ${validator.getEpoch(now())}`);
    console.log(`Catch-up window open for ${CONFIG.catchupMs / 60000} min for epochs that closed after ${new Date(lastAlive).toISOString()}\n`);
    ensureCheckpoint();
  } else {
    console.log('Rules v2: not active (V2_ACTIVATION_EPOCH = null) — running rules v1\n');
  }

  server.listen(CONFIG.port, () => {
    console.log(`HTTP API → http://0.0.0.0:${CONFIG.port}`);
    console.log('Endpoints: /stats /events /ledger /balance/:pubkey /history/:pubkey');
    console.log('           /checkpoint /export /db-stats /peers /relay-status\n');
    console.log(CONFIG.peerIndexers.length ? `Peer indexers: ${CONFIG.peerIndexers.join(', ')}\n` : 'Peer Indexers: none configured\n');
  });

  connectAllRelays();

  setInterval(deepCatchup, CONFIG.deepCatchupIntervalMs);
  setTimeout(deepCatchup, 10000);
  console.log(`⏰ Deep catchup every ${CONFIG.deepCatchupIntervalMs / 60000} min\n`);

  setInterval(() => { try { metaSet('heartbeat_ms', now()); ensureCheckpoint(); } catch (e) { console.error(e.message); } }, CONFIG.heartbeatMs);
  metaSet('heartbeat_ms', now());

  if (CONFIG.peerIndexers.length > 0) {
    setTimeout(syncWithPeers, 5000);
    setInterval(syncWithPeers, CONFIG.syncInterval);
    console.log(`⏰ Peer sync every ${CONFIG.syncInterval / 1000}s\n`);
  }
}

function shutdown() {
  console.log('\nShutting down gracefully...');
  try { metaSet('heartbeat_ms', now()); } catch (e) {}
  relayConnections.forEach(state => {
    if (state.pingInterval) clearInterval(state.pingInterval);
    if (state.ws) state.ws.close();
  });
  if (db) db.close();
  server.close();
  process.exit(0);
}

if (require.main === module) {
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  start();
}

module.exports = {
  CONFIG, validator, server, rejected,
  initDatabase, loadEventsFromDB, handleEvent, getStates, getLedger, getCheckpoint, ensureCheckpoint,
  computeCatchup, metaGet, metaSet, start,
  _events: () => events,
  _reset: () => { events = []; idSet = new Set(); blockByEpoch = new Map(); xferCount = new Map(); frozenCheckpoint = null; stateCache = { key: null }; ledgerCache = { key: null }; bump(); for (const k of Object.keys(rejected)) delete rejected[k]; }
};
