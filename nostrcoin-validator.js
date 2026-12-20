// Nostrcoin Validation Library v0.1.0 - Rules v2 (opt-in) + Halving Schedule
// Pure JavaScript - works in browser or Node.js
// No dependencies, fully deterministic
//
// RULES V1 (default, V2_ACTIVATION_EPOCH = null)
//   Identical to v0.0.5. Nothing changes until an activation epoch is set.
//
// RULES V2 (epochs >= V2_ACTIVATION_EPOCH) - see RULES-V2.md
//   - Epoch winner = LOWEST valid event id, not the earliest claimed timestamp.
//   - Event ids are recomputed (a claimed id is never trusted).
//   - Blocks carry ["d", "<epoch>"]; transfers carry ["seq", n] and ["d", "n"].
//   - Transfers replay in per-account seq order; a sender's clock cannot reorder them.
//   - Within an epoch every spend is checked against the balance at the START of
//     the epoch; credits (incoming transfers, block reward) land at epoch end.
//   - Amounts are integers ("noks", 1 NSTC = 100,000,000) and strictly parsed.
//   - Pre-activation history is frozen into a checkpoint (balance snapshot).
//   - Indexers close an epoch shortly after it ends (checkAdmission) and refuse
//     late or future-dated events.
//
// NOTE: this library verifies event IDS but not Schnorr SIGNATURES (that needs a
// secp256k1 library). Callers that ingest events from untrusted sources must
// verify signatures themselves (the indexer does, using nostr-tools).

const NOSTRCOIN = {
  // Protocol constants
  MAX_SUPPLY: 21000000,
  DECIMALS: 8,
  INITIAL_BLOCK_REWARD: 50,
  HALVING_INTERVAL: 210000, // Halve every 210,000 blocks
  BLOCK_INTERVAL: 600000, // 10 minutes in milliseconds
  DIFFICULTY: 4, // Leading zeros required in event ID

  // Event kinds (custom Nostrcoin kinds)
  KIND_GENESIS: 30000,
  KIND_MINING: 30333,    // NSTC mining attempts
  KIND_TRANSFER: 30334,  // NSTC transfers

  // Protocol identifier
  PROTOCOL_TAG: "nostrcoin",

  // Genesis timestamp: Fri Dec 05 2025 21:00:00 UTC
  GENESIS_TIME: 1764968400000,

  // ── Rules v2 ──────────────────────────────────────────────────────────────
  // First epoch governed by v2. null = v2 disabled (pure v1 behaviour).
  V2_ACTIVATION_EPOCH: null,
  CLOSE_GRACE_MS: 120000,   // an epoch closes this long after it ends
  FUTURE_SKEW_MS: 60000,    // reject created_at further than this into the future
  NOKS_PER_NSTC: 100000000  // 1 NSTC = 1e8 noks
};

// ═════════════════════════════════════════════════════════════════════════════
// Time helpers
// ═════════════════════════════════════════════════════════════════════════════

/** Get the epoch number for a timestamp in milliseconds */
function getEpoch(timestamp) {
  const elapsed = timestamp - NOSTRCOIN.GENESIS_TIME;
  return Math.max(0, Math.floor(elapsed / NOSTRCOIN.BLOCK_INTERVAL));  // Clamp to >=0
}
function epochStartMs(epoch) { return NOSTRCOIN.GENESIS_TIME + epoch * NOSTRCOIN.BLOCK_INTERVAL; }
function epochEndMs(epoch)   { return epochStartMs(epoch + 1); }
function epochCloseMs(epoch) { return epochEndMs(epoch) + NOSTRCOIN.CLOSE_GRACE_MS; }
function isEpochClosed(epoch, nowMs) { return nowMs >= epochCloseMs(epoch); }
/** Highest epoch that is closed at nowMs (may be negative before genesis) */
function lastClosedEpoch(nowMs) {
  return Math.floor((nowMs - NOSTRCOIN.CLOSE_GRACE_MS - NOSTRCOIN.GENESIS_TIME) / NOSTRCOIN.BLOCK_INTERVAL) - 1;
}
function v2Active() {
  return NOSTRCOIN.V2_ACTIVATION_EPOCH !== null && NOSTRCOIN.V2_ACTIVATION_EPOCH !== undefined;
}
function isV2Epoch(epoch) { return v2Active() && epoch >= NOSTRCOIN.V2_ACTIVATION_EPOCH; }
function rulesInfo() {
  return {
    v2ActivationEpoch: v2Active() ? NOSTRCOIN.V2_ACTIVATION_EPOCH : null,
    closeGraceMs: NOSTRCOIN.CLOSE_GRACE_MS,
    futureSkewMs: NOSTRCOIN.FUTURE_SKEW_MS,
    epochMs: NOSTRCOIN.BLOCK_INTERVAL,
    genesisMs: NOSTRCOIN.GENESIS_TIME,
    difficulty: NOSTRCOIN.DIFFICULTY,
    noksPerNstc: NOSTRCOIN.NOKS_PER_NSTC
  };
}

/** Calculate block reward based on block height (with halving) */
function getBlockReward(blockHeight) {
  const halvings = Math.floor(blockHeight / NOSTRCOIN.HALVING_INTERVAL);

  // After 64 halvings, reward becomes 0 (all 21M mined)
  if (halvings >= 64) {
    return 0;
  }

  // Calculate reward: 50 / (2^halvings)
  return NOSTRCOIN.INITIAL_BLOCK_REWARD / Math.pow(2, halvings);
}
function getBlockRewardNoks(blockHeight) {
  return Math.floor(getBlockReward(blockHeight) * NOSTRCOIN.NOKS_PER_NSTC);
}

// ═════════════════════════════════════════════════════════════════════════════
// SHA-256 (synchronous, dependency-free) and event ids
// ═════════════════════════════════════════════════════════════════════════════

const SHA_K = new Uint32Array([
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
]);
function rotr(x, n) { return (x >>> n) | (x << (32 - n)); }

/** SHA-256 of a UTF-8 string, returned as lowercase hex. Synchronous. */
function sha256Hex(str) {
  const bytes = new TextEncoder().encode(str);
  const l = bytes.length;
  const padLen = ((l + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[l] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(padLen - 8, Math.floor((l * 8) / 4294967296));
  dv.setUint32(padLen - 4, (l * 8) >>> 0);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(x => x.toString(16).padStart(8, '0')).join('');
}

/** NIP-01 event id: sha256 of the canonical serialization */
function computeEventId(ev) {
  return sha256Hex(JSON.stringify([
    0, ev.pubkey, ev.created_at, ev.kind, ev.tags,
    (ev.content === undefined || ev.content === null) ? '' : ev.content
  ]));
}
function verifyEventId(ev) {
  return typeof ev.id === 'string' && ev.id === computeEventId(ev);
}

// ═════════════════════════════════════════════════════════════════════════════
// Rules v1 (unchanged from v0.0.5)
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Validate a mining event (v1)
 * Returns: { valid: boolean, reason?: string, reward?: number }
 */
function validateMiningEvent(event, existingEvents = []) {
  // 1. Check event structure
  if (!event.id || !event.pubkey || !event.created_at) {
    return { valid: false, reason: "Missing required fields" };
  }

  // 2. Check protocol tag
  const protocolTag = event.tags?.find(t => t[0] === 'protocol' && t[1] === NOSTRCOIN.PROTOCOL_TAG);
  if (!protocolTag) {
    return { valid: false, reason: "Missing or invalid protocol tag" };
  }

  // 3. Check difficulty (event ID must have N leading zeros)
  const requiredZeros = '0'.repeat(NOSTRCOIN.DIFFICULTY);
  if (!event.id.startsWith(requiredZeros)) {
    return { valid: false, reason: `Event ID must start with ${NOSTRCOIN.DIFFICULTY} zeros` };
  }

  // 4. Determine epoch from timestamp
  const epoch = getEpoch(event.created_at * 1000); // Nostr uses seconds

  // 5. Check if this epoch already has a winner
  const epochWinner = existingEvents.find(e => {
    const eventEpoch = getEpoch(e.created_at * 1000);
    return eventEpoch === epoch && e.id !== event.id;
  });

  if (epochWinner) {
    // If there's already a winner, check if this event is earlier
    if (event.created_at < epochWinner.created_at) {
      // Calculate block height for reward
      const blockHeight = existingEvents.filter(e => e.kind === NOSTRCOIN.KIND_MINING).length;
      const reward = getBlockReward(blockHeight);
      return { valid: true, reason: "Earlier than existing winner", reward, replacesEvent: epochWinner.id };
    }

    // Tie: same timestamp → lexicographically smaller ID wins
    if (event.created_at === epochWinner.created_at && event.id < epochWinner.id) {
      const blockHeight = existingEvents.filter(e => e.kind === NOSTRCOIN.KIND_MINING).length;
      const reward = getBlockReward(blockHeight);
      return { valid: true, reason: "Tie-breaker winner", reward, replacesEvent: epochWinner.id };
    }

    return { valid: false, reason: "Epoch already has a winner" };
  }

  // 6. Check user hasn't mined multiple times in same epoch (spam prevention)
  const userAttemptsThisEpoch = existingEvents.filter(e => {
    const eventEpoch = getEpoch(e.created_at * 1000);
    return e.pubkey === event.pubkey && eventEpoch === epoch;
  });

  if (userAttemptsThisEpoch.length > 0) {
    return { valid: false, reason: "User already attempted mining this epoch" };
  }

  // Calculate block height to determine reward
  const blockHeight = existingEvents.filter(e => e.kind === NOSTRCOIN.KIND_MINING).length;
  const reward = getBlockReward(blockHeight);

  return { valid: true, reward, epoch };
}

/**
 * Validate a transfer event (v1)
 * Returns: { valid: boolean, reason?: string, amount?: number, recipient?: string }
 */
function validateTransferEvent(event, currentBalances = {}) {
  // 1. Check event structure
  if (!event.id || !event.pubkey || !event.sig) {
    return { valid: false, reason: "Missing required fields" };
  }

  // 2. Check protocol tag
  const protocolTag = event.tags?.find(t => t[0] === 'protocol' && t[1] === NOSTRCOIN.PROTOCOL_TAG);
  if (!protocolTag) {
    return { valid: false, reason: "Missing or invalid protocol tag" };
  }

  // 3. Extract recipient and amount from tags
  const recipientTag = event.tags.find(t => t[0] === 'p');
  const amountTag = event.tags.find(t => t[0] === 'amount');

  if (!recipientTag || !amountTag) {
    return { valid: false, reason: "Missing recipient or amount tag" };
  }

  const recipient = recipientTag[1];
  const amount = parseFloat(amountTag[1]);

  // 4. Validate amount
  if (isNaN(amount) || amount <= 0) {
    return { valid: false, reason: "Invalid amount" };
  }

  if (amount > Math.pow(10, NOSTRCOIN.DECIMALS)) {
    return { valid: false, reason: "Amount exceeds maximum precision" };
  }

  // 5. Check sender balance
  const senderBalance = currentBalances[event.pubkey] || 0;
  if (senderBalance < amount) {
    return { valid: false, reason: `Insufficient balance (has ${senderBalance}, needs ${amount})` };
  }

  // 6. Prevent sending to self
  if (event.pubkey === recipient) {
    return { valid: false, reason: "Cannot send to self" };
  }

  return { valid: true, amount, recipient, sender: event.pubkey };
}

/**
 * Compute balances from event history under v1 rules.
 * Returns: { balances, totalSupply, blockHeight, applied }
 * (blockHeight and applied are additions in v0.1.0; balances/totalSupply are unchanged)
 */
function computeBalancesV1(events) {
  const balances = {};
  let totalSupply = 0;
  const applied = [];

  // Sort events by timestamp, then by ID (for deterministic ordering)
  const sortedEvents = [...events].sort((a, b) => {
    if (a.created_at !== b.created_at) {
      return a.created_at - b.created_at;
    }
    return a.id.localeCompare(b.id);
  });

  // Track which epochs have been mined
  const minedEpochs = new Set();
  let blockHeight = 0; // Track actual block count for halving

  for (const event of sortedEvents) {
    if (event.kind === NOSTRCOIN.KIND_MINING) {
      const validation = validateMiningEvent(event, sortedEvents.slice(0, sortedEvents.indexOf(event)));

      if (validation.valid) {
        const epoch = getEpoch(event.created_at * 1000);

        // Only award if epoch not already mined
        if (!minedEpochs.has(epoch)) {
          const reward = getBlockReward(blockHeight);
          balances[event.pubkey] = (balances[event.pubkey] || 0) + reward;
          totalSupply += reward;
          minedEpochs.add(epoch);
          applied.push({
            type: 'mined', epoch, ts: event.created_at, id: event.id,
            pubkey: event.pubkey, amount: reward, blockHeight
          });
          blockHeight++; // Increment block height for halving calculation
        }
      }
    }

    if (event.kind === NOSTRCOIN.KIND_TRANSFER) {
      const validation = validateTransferEvent(event, balances);

      if (validation.valid) {
        balances[validation.sender] = (balances[validation.sender] || 0) - validation.amount;
        balances[validation.recipient] = (balances[validation.recipient] || 0) + validation.amount;
        applied.push({
          type: 'transfer', epoch: getEpoch(event.created_at * 1000), ts: event.created_at,
          id: event.id, sender: validation.sender, recipient: validation.recipient,
          amount: validation.amount
        });
      }
    }
  }

  return { balances, totalSupply, blockHeight, applied };
}

/** Transaction history for one pubkey under v1 rules (unchanged from v0.0.5) */
function getHistoryV1(pubkey, events) {
  const history = [];

  const sortedEvents = [...events].sort((a, b) => a.created_at - b.created_at);
  let blockHeight = 0;

  for (const event of sortedEvents) {
    if (event.kind === NOSTRCOIN.KIND_MINING && event.pubkey === pubkey) {
      const validation = validateMiningEvent(event, sortedEvents.slice(0, sortedEvents.indexOf(event)));
      if (validation.valid) {
        const reward = getBlockReward(blockHeight);
        history.push({
          type: 'mined',
          amount: reward,
          timestamp: event.created_at,
          eventId: event.id,
          blockHeight: blockHeight
        });
        blockHeight++;
      }
    } else if (event.kind === NOSTRCOIN.KIND_MINING) {
      // Track block height even for other miners
      const validation = validateMiningEvent(event, sortedEvents.slice(0, sortedEvents.indexOf(event)));
      if (validation.valid) {
        blockHeight++;
      }
    }

    if (event.kind === NOSTRCOIN.KIND_TRANSFER) {
      const recipientTag = event.tags.find(t => t[0] === 'p');
      const amountTag = event.tags.find(t => t[0] === 'amount');

      if (recipientTag && amountTag) {
        const recipient = recipientTag[1];
        const amount = parseFloat(amountTag[1]);

        if (event.pubkey === pubkey) {
          history.push({
            type: 'sent',
            amount: -amount,
            recipient: recipient,
            timestamp: event.created_at,
            eventId: event.id
          });
        } else if (recipient === pubkey) {
          history.push({
            type: 'received',
            amount: amount,
            sender: event.pubkey,
            timestamp: event.created_at,
            eventId: event.id
          });
        }
      }
    }
  }

  return history;
}

// ═════════════════════════════════════════════════════════════════════════════
// Rules v2
// ═════════════════════════════════════════════════════════════════════════════

const HEX64 = /^[0-9a-f]{64}$/;
function tagValue(ev, name) {
  const t = ev.tags.find(x => Array.isArray(x) && x[0] === name);
  return t ? t[1] : undefined;
}

/** Strict decimal amount -> integer noks, or null. Max 8 decimals, no exponents. */
function parseAmountNoks(s) {
  if (typeof s !== 'string') return null;
  const m = /^(0|[1-9][0-9]{0,8})(?:\.([0-9]{1,8}))?$/.exec(s);
  if (!m) return null;
  const whole = Number(m[1]);
  const frac = m[2] ? Number(m[2].padEnd(8, '0')) : 0;
  const noks = whole * NOSTRCOIN.NOKS_PER_NSTC + frac;
  if (noks <= 0 || noks > NOSTRCOIN.MAX_SUPPLY * NOSTRCOIN.NOKS_PER_NSTC) return null;
  return noks;
}
function formatNoks(noks) {
  const K = NOSTRCOIN.NOKS_PER_NSTC;
  return Math.floor(noks / K) + '.' + String(noks % K).padStart(8, '0');
}

function baseStructure(ev, kind) {
  if (!ev || typeof ev !== 'object') return 'malformed event';
  if (ev.kind !== kind) return 'wrong kind';
  if (typeof ev.id !== 'string' || !HEX64.test(ev.id)) return 'bad id';
  if (typeof ev.pubkey !== 'string' || !HEX64.test(ev.pubkey)) return 'bad pubkey';
  if (!Number.isInteger(ev.created_at) || ev.created_at <= 0) return 'bad created_at';
  if (!Array.isArray(ev.tags)) return 'bad tags';
  if (!ev.tags.some(t => Array.isArray(t) && t[0] === 'protocol' && t[1] === NOSTRCOIN.PROTOCOL_TAG)) {
    return 'missing protocol tag';
  }
  if (!verifyEventId(ev)) return 'id does not match event content';
  return null;
}

/** v2 structural validity of a block candidate (no epoch-winner logic) */
function validateBlockV2(ev) {
  const bad = baseStructure(ev, NOSTRCOIN.KIND_MINING);
  if (bad) return { valid: false, reason: bad };
  if (!ev.id.startsWith('0'.repeat(NOSTRCOIN.DIFFICULTY))) {
    return { valid: false, reason: `Event ID must start with ${NOSTRCOIN.DIFFICULTY} zeros` };
  }
  const epoch = getEpoch(ev.created_at * 1000);
  if (tagValue(ev, 'd') !== String(epoch)) {
    return { valid: false, reason: `d tag must equal the epoch number (${epoch})` };
  }
  return { valid: true, epoch, pubkey: ev.pubkey, id: ev.id };
}

/** v2 structural validity of a transfer (balance/seq are checked during replay) */
function validateTransferV2(ev) {
  const bad = baseStructure(ev, NOSTRCOIN.KIND_TRANSFER);
  if (bad) return { valid: false, reason: bad };
  const recipient = tagValue(ev, 'p');
  if (typeof recipient !== 'string' || !HEX64.test(recipient)) return { valid: false, reason: 'bad recipient' };
  if (recipient === ev.pubkey) return { valid: false, reason: 'Cannot send to self' };
  const amountNoks = parseAmountNoks(tagValue(ev, 'amount'));
  if (amountNoks === null) return { valid: false, reason: 'Invalid amount' };
  const seqStr = tagValue(ev, 'seq');
  if (typeof seqStr !== 'string' || !/^(0|[1-9][0-9]{0,14})$/.test(seqStr)) {
    return { valid: false, reason: 'Invalid seq' };
  }
  if (tagValue(ev, 'd') !== seqStr) return { valid: false, reason: 'd tag must equal seq' };
  return {
    valid: true, epoch: getEpoch(ev.created_at * 1000), id: ev.id,
    sender: ev.pubkey, recipient, amountNoks, seq: Number(seqStr)
  };
}

function inCatchup(epoch, nowMs, opts) {
  return typeof opts.catchupUntilMs === 'number' && typeof opts.catchupFromMs === 'number' &&
    nowMs < opts.catchupUntilMs && epochCloseMs(epoch) > opts.catchupFromMs;
}

/**
 * Should an indexer admit this event right now?
 * opts.catchupFromMs / catchupUntilMs: after downtime, epochs that closed while the
 * indexer was offline stay open until catchupUntilMs so it can fetch what it missed.
 * Returns { ok, reason?, epoch?, v2? }.
 */
function checkAdmission(ev, nowMs, opts = {}) {
  if (!ev || typeof ev !== 'object') return { ok: false, reason: 'malformed event' };
  if (ev.kind !== NOSTRCOIN.KIND_MINING && ev.kind !== NOSTRCOIN.KIND_TRANSFER) {
    return { ok: false, reason: 'unsupported kind' };
  }
  const bad = baseStructure(ev, ev.kind);
  if (bad) return { ok: false, reason: bad };

  const epoch = getEpoch(ev.created_at * 1000);
  if (!v2Active()) return { ok: true, epoch, v2: false };

  const ACT = NOSTRCOIN.V2_ACTIVATION_EPOCH;
  if (epoch < ACT) {
    // pre-v2 history: open until the checkpoint is frozen
    if (nowMs >= epochCloseMs(ACT - 1) && !inCatchup(epoch, nowMs, opts)) {
      return { ok: false, reason: 'pre-v2 history is frozen', epoch };
    }
    return { ok: true, epoch, v2: false };
  }

  if (ev.created_at * 1000 > nowMs + NOSTRCOIN.FUTURE_SKEW_MS) {
    return { ok: false, reason: 'created_at is in the future', epoch };
  }
  if (isEpochClosed(epoch, nowMs) && !inCatchup(epoch, nowMs, opts)) {
    return { ok: false, reason: 'epoch is closed', epoch };
  }
  const v = ev.kind === NOSTRCOIN.KIND_MINING ? validateBlockV2(ev) : validateTransferV2(ev);
  if (!v.valid) return { ok: false, reason: v.reason, epoch };
  return { ok: true, epoch, v2: true, parsed: v };
}

// ── Checkpoints ──────────────────────────────────────────────────────────────

/** Canonical hash of a state snapshot (zero balances/seqs are omitted) */
function hashState(s) {
  const lines = ['through:' + s.throughEpoch, 'height:' + s.blockHeight];
  for (const pk of Object.keys(s.balances).sort()) {
    if (s.balances[pk] !== 0) lines.push('b:' + pk + ':' + s.balances[pk]);
  }
  for (const pk of Object.keys(s.nextSeq || {}).sort()) {
    if (s.nextSeq[pk] !== 0) lines.push('s:' + pk + ':' + s.nextSeq[pk]);
  }
  return sha256Hex(lines.join('\n'));
}
function finalizeCheckpoint(cp) { cp.hash = hashState(cp); return cp; }
function verifyCheckpoint(cp) {
  return !!cp && typeof cp.hash === 'string' && cp.hash === hashState(cp);
}

/**
 * Freeze v1 history up to and including throughEpoch into a snapshot.
 * Balances are integer noks. This is what replaces re-validating old events.
 */
function makeCheckpoint(events, throughEpoch) {
  const K = NOSTRCOIN.NOKS_PER_NSTC;
  const upto = events.filter(e => getEpoch(e.created_at * 1000) <= throughEpoch);
  const r = computeBalancesV1(upto);
  const balances = {};
  for (const [pk, b] of Object.entries(r.balances)) {
    const n = Math.round(b * K);
    if (n !== 0) balances[pk] = n;
  }
  return finalizeCheckpoint({
    version: 1, throughEpoch, blockHeight: r.blockHeight, balances, nextSeq: {}
  });
}

// ── v2 replay ────────────────────────────────────────────────────────────────

/**
 * Replay events under v2 rules on top of a checkpoint.
 * opts.checkpoint   snapshot to start from (default: built from events, through ACT-1)
 * opts.throughEpoch stop after this epoch (e.g. last closed epoch => "confirmed" state)
 * Returns balances (NSTC), balancesNoks, totalSupply, blockHeight, nextSeq, applied, stateHash...
 */
function computeStateV2(events, opts = {}) {
  const ACT = NOSTRCOIN.V2_ACTIVATION_EPOCH;
  const K = NOSTRCOIN.NOKS_PER_NSTC;
  const cp = opts.checkpoint || makeCheckpoint(events, ACT - 1);

  const bal = new Map(Object.entries(cp.balances));
  const nextSeq = new Map(Object.entries(cp.nextSeq || {}));
  let blockHeight = cp.blockHeight;
  const startEpoch = Math.max(ACT, cp.throughEpoch + 1);
  const stopEpoch = (opts.throughEpoch === undefined || opts.throughEpoch === null) ? Infinity : opts.throughEpoch;

  const blocksBy = new Map();   // epoch -> [block]
  const xfersBy = new Map();    // epoch -> Map(sender -> [transfer])
  for (const ev of events) {
    if (ev.kind === NOSTRCOIN.KIND_MINING) {
      const v = validateBlockV2(ev);
      if (!v.valid || v.epoch < startEpoch || v.epoch > stopEpoch) continue;
      if (!blocksBy.has(v.epoch)) blocksBy.set(v.epoch, []);
      blocksBy.get(v.epoch).push({ ev, v });
    } else if (ev.kind === NOSTRCOIN.KIND_TRANSFER) {
      const v = validateTransferV2(ev);
      if (!v.valid || v.epoch < startEpoch || v.epoch > stopEpoch) continue;
      if (!xfersBy.has(v.epoch)) xfersBy.set(v.epoch, new Map());
      const m = xfersBy.get(v.epoch);
      if (!m.has(v.sender)) m.set(v.sender, []);
      m.get(v.sender).push({ ev, v });
    }
  }

  const epochs = [...new Set([...blocksBy.keys(), ...xfersBy.keys()])].sort((a, b) => a - b);
  const applied = [];
  let lastEpoch = cp.throughEpoch;

  for (const epoch of epochs) {
    lastEpoch = epoch;
    const credits = [];

    // Transfers: per sender, strictly in seq order. Spends use the balance the
    // account had at the START of the epoch (minus its own earlier spends here);
    // credits are held back until the epoch ends.
    if (xfersBy.has(epoch)) {
      const m = xfersBy.get(epoch);
      for (const sender of [...m.keys()].sort()) {
        const bySeq = new Map();
        for (const t of m.get(sender)) {
          if (!bySeq.has(t.v.seq)) bySeq.set(t.v.seq, []);
          bySeq.get(t.v.seq).push(t);
        }
        let exp = nextSeq.get(sender) || 0;
        while (bySeq.has(exp)) {
          const cands = bySeq.get(exp);
          let pick = cands[0];
          for (const c of cands) if (c.ev.id < pick.ev.id) pick = c;   // lowest id wins a seq conflict
          const have = bal.get(sender) || 0;
          if (pick.v.amountNoks > have) break;                          // insufficient: seq is NOT consumed
          bal.set(sender, have - pick.v.amountNoks);
          credits.push([pick.v.recipient, pick.v.amountNoks]);
          applied.push({
            type: 'transfer', epoch, ts: pick.ev.created_at, id: pick.ev.id,
            sender, recipient: pick.v.recipient, amount: pick.v.amountNoks / K,
            amountNoks: pick.v.amountNoks, seq: exp
          });
          exp++;
          nextSeq.set(sender, exp);
        }
      }
    }
    for (const [r, a] of credits) bal.set(r, (bal.get(r) || 0) + a);

    // Block: the lowest valid id for the epoch wins
    if (blocksBy.has(epoch)) {
      let win = null;
      for (const c of blocksBy.get(epoch)) if (!win || c.ev.id < win.ev.id) win = c;
      const reward = getBlockRewardNoks(blockHeight);
      bal.set(win.ev.pubkey, (bal.get(win.ev.pubkey) || 0) + reward);
      applied.push({
        type: 'mined', epoch, ts: win.ev.created_at, id: win.ev.id,
        pubkey: win.ev.pubkey, amount: reward / K, amountNoks: reward, blockHeight
      });
      blockHeight++;
    }
  }

  const balancesNoks = {};
  const balances = {};
  let supplyNoks = 0;
  for (const [pk, n] of bal) {
    if (n > 0) { balancesNoks[pk] = n; balances[pk] = n / K; supplyNoks += n; }
  }
  const nextSeqObj = {};
  for (const [pk, n] of nextSeq) if (n !== 0) nextSeqObj[pk] = n;
  const throughEpoch = (opts.throughEpoch === undefined || opts.throughEpoch === null)
    ? Math.max(cp.throughEpoch, lastEpoch) : opts.throughEpoch;

  return {
    rules: 'v2', balances, balancesNoks, totalSupply: supplyNoks / K, blockHeight,
    nextSeq: nextSeqObj, applied, throughEpoch, checkpoint: cp,
    stateHash: hashState({ throughEpoch, blockHeight, balances: balancesNoks, nextSeq: nextSeqObj })
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// Public API (dispatches on whether v2 is active)
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Compute current balances from event history.
 * v1: { balances, totalSupply, blockHeight, applied }
 * v2: same keys plus nextSeq, balancesNoks, stateHash, throughEpoch, checkpoint
 */
function computeBalances(events, opts = {}) {
  if (!v2Active()) return computeBalancesV1(events);
  return computeStateV2(events, opts);
}

/** Get balance for a specific pubkey */
function getBalance(pubkey, events, opts = {}) {
  const { balances } = computeBalances(events, opts);
  return balances[pubkey] || 0;
}

/**
 * Chronological ledger of everything that changed a balance, v1 part first.
 * Returns { rules, balances, totalSupply, entries, ... }
 */
function buildLedger(events, opts = {}) {
  if (!v2Active()) {
    const r = computeBalancesV1(events);
    return { rules: 'v1', balances: r.balances, totalSupply: r.totalSupply, entries: r.applied, nextSeq: {} };
  }
  const ACT = NOSTRCOIN.V2_ACTIVATION_EPOCH;
  const cp = opts.checkpoint || makeCheckpoint(events, ACT - 1);
  const v1 = computeBalancesV1(events.filter(e => getEpoch(e.created_at * 1000) <= ACT - 1));
  const s = computeStateV2(events, { checkpoint: cp, throughEpoch: opts.throughEpoch });
  const entries = v1.applied.concat(s.applied);
  return {
    rules: 'v2', balances: s.balances, totalSupply: s.totalSupply, nextSeq: s.nextSeq,
    stateHash: s.stateHash, throughEpoch: s.throughEpoch, entries
  };
}

/** Transaction history for a specific pubkey */
function getHistory(pubkey, events, opts = {}) {
  if (!v2Active()) return getHistoryV1(pubkey, events);
  const { entries } = buildLedger(events, opts);
  const history = [];
  for (const e of entries) {
    if (e.type === 'mined' && e.pubkey === pubkey) {
      history.push({ type: 'mined', amount: e.amount, timestamp: e.ts, eventId: e.id, blockHeight: e.blockHeight });
    } else if (e.type === 'transfer') {
      if (e.sender === pubkey) {
        history.push({ type: 'sent', amount: -e.amount, recipient: e.recipient, timestamp: e.ts, eventId: e.id });
      } else if (e.recipient === pubkey) {
        history.push({ type: 'received', amount: e.amount, sender: e.sender, timestamp: e.ts, eventId: e.id });
      }
    }
  }
  return history;
}

/**
 * Hash function for mining (SHA-256)
 * Works in both browser and Node.js
 */
async function hashData(data) {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    // Browser
    const encoded = new TextEncoder().encode(data);
    const hashBuffer = await crypto.subtle.digest('SHA-256', encoded);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  } else if (typeof require !== 'undefined') {
    // Node.js
    const crypto = require('crypto');
    return crypto.createHash('sha256').update(data).digest('hex');
  }
  throw new Error('No crypto implementation available');
}

// Export
const API = {
  NOSTRCOIN,
  getEpoch, epochStartMs, epochEndMs, epochCloseMs, isEpochClosed, lastClosedEpoch,
  v2Active, isV2Epoch, rulesInfo,
  getBlockReward, getBlockRewardNoks,
  sha256Hex, computeEventId, verifyEventId,
  validateMiningEvent, validateTransferEvent,
  validateBlockV2, validateTransferV2, parseAmountNoks, formatNoks,
  checkAdmission,
  hashState, finalizeCheckpoint, verifyCheckpoint, makeCheckpoint,
  computeBalancesV1, computeStateV2, computeBalances,
  getBalance, buildLedger, getHistory, getHistoryV1,
  hashData
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = API;
}

if (typeof window !== 'undefined') {
  window.NostrcoinValidator = API;
}
