// Background service worker for Reddit Repost Guard
// Handles all network requests, rate limiting, caching, and blocking

importScripts('db.js');

const STORAGE_KEYS = {
  USERS: 'users',
  VERDICTS: 'verdicts',
  BLOCKLOG: 'blocklog',
  ALLOWLIST: 'allowlist',
  SETTINGS: 'settings',
  STATS: 'stats',
  TOKEN_BUCKET: 'tokenBucket',
  MUTED_SUBS: 'mutedSubs',
  PENDING_LOOKUPS: 'pendingLookups'
};

// Migration already ran everywhere; no per-install chrome.storage.local migration needed.
// Old chrome.storage.local data remains on disk as backup.
// MIGRATED_FLAG_KEY and migrateFromChromeStorage() removed.

const LOG_LEVELS = { error: 0, info: 1, debug: 2, trace: 3 };

const DEFAULT_SETTINGS = {
  mode: 'watch',
  thresholds: {
    minKarma: 700000,
    velocityPerDay: 300,
    linkHeavyRatio: 3,
    linkHeavyMin: 150000,
    feedRepetition: 3,
    usernamePatternWeight: 0.5,
    blockThreshold: 3
  },
  hardBlockEnabled: false,
  paused: false,
  logLevel: 'info',
  hiddenPostDisplay: 'placeholder', // 'placeholder' (collapsed tile with Show&restore/Not-a-bot) or 'gone' (display:none, no placeholder)
  customCss: '',                    // user override CSS injected after built-in styles (targets .rrg-* classes)
  subFilterPatterns: ''             // newline-separated regex patterns to filter subreddits locally (case-insensitive)
};

// Token bucket config:
// - capacity 6: burst up to 6 instant requests
// - refillRate 30/min (0.5/sec): sustained ~1 request per 2 seconds
// - maxQueueSize 200: allow queueing during scroll bursts
// Rationale: anonymous ~10/min historic, logged-in (credentials:include) ~60/min,
// 30/min is a safe middle that won't trigger rate limits
const TOKEN_BUCKET_CONFIG = {
  capacity: 6,
  refillRate: 30 / 60, // 30 per minute = 0.5/sec
  maxQueueSize: 200
};

// 429 backoff state (persisted in tokenBucket)
let rateLimitedUntil = 0;
let consecutive429 = 0;

// GraphQL mutation rate limit state (for 200-embedded rate limits)
let mutationLimitedUntil = 0;
let consecutiveMutationLimited = 0;

const CACHE_TTL = {
  users: 7 * 24 * 60 * 60 * 1000, // 7 days
  verdicts: 30 * 24 * 60 * 60 * 1000 // 30 days
};

const BLOCKLOG_MAX = 500;

let tokenBucket = {
  tokens: TOKEN_BUCKET_CONFIG.capacity,
  lastRefill: Date.now(),
  queue: []
};

// Persistent pending lookups (usernames) for SW restart survival - best-effort observability only
// Not rehydrated as real jobs (functions can't be serialized). Used only for debugging what was queued at last checkpoint.
let pendingLookups = [];

// Inflight dedupe: track usernames currently being fetched or queued
const inflightUsernames = new Set();

let userCache = new Map();
let verdictCache = new Map();
let allowlistCache = new Set();
let mutedSubsCache = new Map(); // subredditId -> {id, name, ts}
let settingsCache = { ...DEFAULT_SETTINGS };
let statsCache = { checkedToday: 0, date: new Date().toISOString().split('T')[0], hiddenToday: 0 };

// Init state: resolves after fast path (settings + throttle state ready)
// Heavy path (caches, rehydration) runs in background after
let initPromise = null;
let settingsReady = false;

function rlog(level, ...args) {
  const currentLevel = LOG_LEVELS[settingsCache.logLevel] ?? LOG_LEVELS.info;
  if (LOG_LEVELS[level] <= currentLevel) {
    const prefix = `[RRG][background:${level}]`;
    if (level === 'error') {
      console.error(prefix, ...args);
    } else {
      console.log(prefix, ...args);
    }
  }
}

// Fast init: load settings + minimal throttle/pending state needed for correctness
// Resolves initPromise so GET_SETTINGS can return real data immediately
async function fastInit() {
  try {
    // Load initial data from IndexedDB - only keyval store (settings, stats, throttle, pending, allowlist, mutedSubs)
    const data = await DB.kvGetMultiple([
      STORAGE_KEYS.TOKEN_BUCKET,
      STORAGE_KEYS.ALLOWLIST,
      STORAGE_KEYS.SETTINGS,
      STORAGE_KEYS.STATS,
      STORAGE_KEYS.MUTED_SUBS,
      STORAGE_KEYS.PENDING_LOOKUPS
    ]);

    if (data[STORAGE_KEYS.TOKEN_BUCKET]) {
      tokenBucket = { ...TOKEN_BUCKET_CONFIG, ...data[STORAGE_KEYS.TOKEN_BUCKET] };
      // queue is in-memory only (holds functions, never persisted); restored
      // state carries queueDepth for observability, not the queue itself
      tokenBucket.queue = [];
      // Restore 429 backoff state
      rateLimitedUntil = tokenBucket.rateLimitedUntil || 0;
      consecutive429 = tokenBucket.consecutive429 || 0;
      // Restore mutation rate limit state
      mutationLimitedUntil = tokenBucket.mutationLimitedUntil || 0;
      consecutiveMutationLimited = tokenBucket.consecutiveMutationLimited || 0;
    }

    if (data[STORAGE_KEYS.ALLOWLIST]) {
      allowlistCache = new Set(data[STORAGE_KEYS.ALLOWLIST]);
    }

    if (data[STORAGE_KEYS.SETTINGS]) {
      settingsCache = { ...DEFAULT_SETTINGS, ...data[STORAGE_KEYS.SETTINGS] };
    }

    if (data[STORAGE_KEYS.STATS]) {
      statsCache = { ...statsCache, ...data[STORAGE_KEYS.STATS] };
      const today = new Date().toISOString().split('T')[0];
      if (statsCache.date !== today) {
        statsCache = { checkedToday: 0, date: today, hiddenToday: 0 };
        await saveStats();
      }
    }

    if (data[STORAGE_KEYS.MUTED_SUBS]) {
      mutedSubsCache = new Map(data[STORAGE_KEYS.MUTED_SUBS].map(s => [s.id, s]));
    }

    // Load persistent pending lookups
    if (data[STORAGE_KEYS.PENDING_LOOKUPS]) {
      pendingLookups = data[STORAGE_KEYS.PENDING_LOOKUPS] || [];
      rlog('info', 'Rehydrated pending lookups', { count: pendingLookups.length });
    }

    // Schedule alarm for any active backoff expiry (throttle compliance: must be ready before lookups)
    scheduleBackoffAlarms();

    settingsReady = true;
    rlog('info', 'Fast init complete (settings + throttle ready)', { mode: settingsCache.mode });
  } catch (e) {
    rlog('error', 'Fast init error:', e);
    settingsReady = true; // Unblock GET_SETTINGS even on error
    throw e;
  }
}

// Full init: heavy work (caches, rehydration, interval) - runs after fastInit
async function fullInit() {
  try {
    // Lazy caches: no full scans on startup. On-demand reads via getUserEntry/getVerdictEntry.
    // Periodic expiry sweep via daily alarm.

    setInterval(() => {
      refillTokens();
      processQueue();
    }, 1000);

    processQueue();

    rlog('info', 'Full init complete (caches + queue)', { throttle: { capacity: TOKEN_BUCKET_CONFIG.capacity, refillPerMin: TOKEN_BUCKET_CONFIG.refillRate * 60 } });
  } catch (e) {
    rlog('error', 'Full init error:', e);
  }
}

// Main init: runs fastInit, then fullInit in background
async function init() {
  try {
    await fastInit();
    // Don't await fullInit - let it run in background
    fullInit();
  } catch (e) {
    rlog('error', 'Init error:', e);
  }
}

// Initialize and capture the promise for GET_SETTINGS to await
initPromise = init();

// Lazy on-demand user entry read with TTL check
// Returns entry if fresh, null if expired/missing
async function getUserEntry(username) {
  const key = username.toLowerCase();
  const cached = userCache.get(key);
  if (cached && (Date.now() - cached.ts) < CACHE_TTL.users) {
    return cached;
  }
  try {
    const entry = await DB.usersGet(key);
    if (entry && (Date.now() - entry.ts) < CACHE_TTL.users) {
      userCache.set(key, entry);
      return entry;
    }
    // Expired or missing - don't cache
    if (cached) userCache.delete(key);
    return null;
  } catch (e) {
    rlog('error', 'getUserEntry error:', e);
    return cached || null; // Return stale cache on error
  }
}

// Lazy on-demand verdict entry read with TTL check
// Returns entry if fresh, null if expired/missing
async function getVerdictEntry(username) {
  const key = username.toLowerCase();
  const cached = verdictCache.get(key);
  if (cached && (Date.now() - cached.ts) < CACHE_TTL.verdicts) {
    return cached;
  }
  try {
    const entry = await DB.verdictsGet(key);
    if (entry && (Date.now() - entry.ts) < CACHE_TTL.verdicts) {
      // Migration: map legacy 'soft'/'hard' verdicts to 'hidden' with blockStatus unknown
      if (entry.verdict === 'soft' || entry.verdict === 'hard') {
        entry = {
          ...entry,
          verdict: 'hidden',
          blockStatus: { state: 'unknown', ts: entry.ts }
        };
        // Persist migrated entry back to IDB
        await DB.verdictsPut(key, entry);
      }
      verdictCache.set(key, entry);
      return entry;
    }
    // Expired or missing - don't cache
    if (cached) verdictCache.delete(key);
    return null;
  } catch (e) {
    rlog('error', 'getVerdictEntry error:', e);
    return cached || null; // Return stale cache on error
  }
}

// Periodic expiry sweep: delete expired entries from IDB
async function sweepExpired() {
  try {
    const [usersDeleted, verdictsDeleted] = await Promise.all([
      DB.usersDeleteExpired(CACHE_TTL.users),
      DB.verdictsDeleteExpired(CACHE_TTL.verdicts)
    ]);
    if (usersDeleted > 0 || verdictsDeleted > 0) {
      rlog('info', 'Swept expired entries', { usersDeleted, verdictsDeleted });
    }
  } catch (e) {
    rlog('error', 'Sweep expired error:', e);
  }
}

async function saveTokenBucket() {
  try {
    // Persist only serializable throttle state + queueDepth for observability
    // Queue array (with functions) stays in-memory only
    const toStore = {
      tokens: tokenBucket.tokens,
      lastRefill: tokenBucket.lastRefill,
      rateLimitedUntil,
      consecutive429,
      mutationLimitedUntil,
      consecutiveMutationLimited,
      queueDepth: Array.isArray(tokenBucket.queue) ? tokenBucket.queue.length : 0
    };
    await DB.kvSet(STORAGE_KEYS.TOKEN_BUCKET, toStore);
  } catch (e) {
    rlog('error', 'Save token bucket error:', e);
  }
}

// Persistent pending lookups management
async function savePendingLookups() {
  try {
    // Cap at maxQueueSize, dedupe
    const unique = [...new Set(pendingLookups)].slice(0, TOKEN_BUCKET_CONFIG.maxQueueSize);
    pendingLookups = unique;
    await DB.kvSet(STORAGE_KEYS.PENDING_LOOKUPS, pendingLookups);
  } catch (e) {
    rlog('error', 'Save pending lookups error:', e);
  }
}

async function addPendingLookup(username) {
  const key = username.toLowerCase();
  if (!pendingLookups.some(u => u.toLowerCase() === key)) {
    pendingLookups.push(username);
    await savePendingLookups();
  }
}

async function removePendingLookup(username) {
  const key = username.toLowerCase();
  const idx = pendingLookups.findIndex(u => u.toLowerCase() === key);
  if (idx !== -1) {
    pendingLookups.splice(idx, 1);
    await savePendingLookups();
  }
}

// Alarm scheduling for backoff expiry wake-up
// Use `when` (ms since epoch) for sub-minute precision, else delayInMinutes
function scheduleBackoffAlarms() {
  const now = Date.now();
  
  // Clear existing backoff alarms
  chrome.alarms.clear('rateLimitBackoff');
  chrome.alarms.clear('mutationLimitBackoff');
  
  function createAlarm(name, until) {
    if (until <= now) return;
    const delayMs = until - now;
    if (delayMs < 60000) {
      // Sub-minute: use `when` (ms since epoch) for precision
      chrome.alarms.create(name, { when: until + 1000 }); // +1s buffer
      rlog('trace', `Scheduled ${name} alarm (sub-minute)`, { delayMs, when: until + 1000 });
    } else {
      // Minute+: use delayInMinutes (ceil)
      const delayMinutes = Math.ceil(delayMs / 60000);
      chrome.alarms.create(name, { delayInMinutes: delayMinutes });
      rlog('trace', `Scheduled ${name} alarm`, { delayMinutes, until });
    }
  }
  
  if (rateLimitedUntil > now) {
    createAlarm('rateLimitBackoff', rateLimitedUntil);
  }
  
  if (mutationLimitedUntil > now) {
    createAlarm('mutationLimitBackoff', mutationLimitedUntil);
  }
}

function refillTokens() {
  const now = Date.now();
  const elapsed = (now - tokenBucket.lastRefill) / 1000;
  const newTokens = Math.min(
    TOKEN_BUCKET_CONFIG.capacity,
    tokenBucket.tokens + elapsed * TOKEN_BUCKET_CONFIG.refillRate
  );
  if (newTokens !== tokenBucket.tokens) {
    rlog('trace', 'Token refill', { elapsed: elapsed.toFixed(2), oldTokens: tokenBucket.tokens.toFixed(2), newTokens: newTokens.toFixed(2), queueLen: tokenBucket.queue.length });
  }
  tokenBucket.tokens = newTokens;
  tokenBucket.lastRefill = now;
  saveTokenBucket();
}

function canMakeRequest() {
  refillTokens();
  const now = Date.now();
  if (now < rateLimitedUntil) {
    return false; // 429 cooldown active
  }
  return tokenBucket.tokens >= 1;
}

function consumeToken() {
  tokenBucket.tokens = Math.max(0, tokenBucket.tokens - 1);
  saveTokenBucket();
}

function queueRequest(fn, resolve, reject, username) {
  if (!Array.isArray(tokenBucket.queue)) tokenBucket.queue = [];
  if (tokenBucket.queue.length >= TOKEN_BUCKET_CONFIG.maxQueueSize) {
    reject(new Error('Request queue full'));
    return;
  }
  tokenBucket.queue.push({ fn, resolve, reject, username });
  if (username) {
    addPendingLookup(username); // fire-and-forget; persistence best-effort
  }
  rlog('trace', 'Request queued', { queueLen: tokenBucket.queue.length, tokens: tokenBucket.tokens.toFixed(2), username });
  saveTokenBucket();
  processQueue();
}

async function processQueue() {
  if (!Array.isArray(tokenBucket.queue)) tokenBucket.queue = [];
  let processed = 0;
  while (tokenBucket.queue.length > 0 && canMakeRequest()) {
    const { fn, resolve, reject, username } = tokenBucket.queue.shift();
    if (username) {
      inflightUsernames.delete(username);
      removePendingLookup(username); // fire-and-forget; persistence best-effort
    }
    consumeToken();
    processed++;
    try {
      const result = await fn();
      resolve(result);
    } catch (e) {
      reject(e);
    }
  }
  if (processed > 0) {
    rlog('trace', 'Queue drained', { processed, remaining: tokenBucket.queue.length, tokens: tokenBucket.tokens.toFixed(2) });
  }
  saveTokenBucket();
}

async function rateLimitedFetch(url, options = {}) {
  return new Promise((resolve, reject) => {
    const execute = async () => {
      try {
        const response = await fetch(url, {
          ...options,
          credentials: 'include'
        });
        if (!response.ok) {
          const err = new Error(`HTTP ${response.status}: ${response.statusText}`);
          err.status = response.status;
          err.response = response;
          throw err;
        }
        return response;
      } catch (e) {
        if (!e.status) {
          // Network error - no status available
          e.status = 0;
        }
        throw e;
      }
    };
    queueRequest(execute, resolve, reject);
  });
}

// Fetch single user via /user/{username}/about.json
// Throws error with .status property on non-2xx
async function fetchUserSingle(username) {
  const url = `https://www.reddit.com/user/${encodeURIComponent(username)}/about.json`;
  rlog('debug', 'fetchUserSingle', { url });
  const response = await rateLimitedFetch(url);
  const data = await response.json();
  // about.json wraps in {data: {...}} but be tolerant
  return data.data ?? data;
}

async function getUserData(usernames) {
  const results = {};
  const toFetch = [];
  const failed = []; // usernames that hit 429/5xx and should be retried later

  for (const name of usernames) {
    const key = name.toLowerCase();
    const cached = await getUserEntry(name);
    if (cached) {
      results[name] = cached;
    } else {
      toFetch.push(name);
    }
  }

  rlog('debug', 'getUserData', { total: usernames.length, cacheHits: usernames.length - toFetch.length, toFetch });

  if (toFetch.length === 0) return { results, failed };

  const now = Date.now();
  const updates = {};

  for (const name of toFetch) {
    const key = name.toLowerCase();

    // Dedupe: skip if already inflight (in queue or currently fetching)
    if (inflightUsernames.has(key)) {
      rlog('trace', 'Coalesced duplicate request', { username: name });
      continue;
    }

    // Also check queue for same username
    const alreadyQueued = tokenBucket.queue.some(item => item.username?.toLowerCase() === key);
    if (alreadyQueued) {
      rlog('trace', 'Coalesced duplicate in queue', { username: name });
      continue;
    }

    inflightUsernames.add(key);

    try {
      const user = await fetchUserSingle(name);

      // 2xx success - user data exists
      const entry = {
        link: user.link_karma || 0,
        comment: user.comment_karma || 0,
        created: user.created_utc || 0,
        isSuspended: user.is_suspended || false,
        isEmployee: user.is_employee || false,
        isMod: user.is_mod || false,
        verified: user.verified || false,
        ts: now
      };
      results[name] = entry;
      updates[key] = entry;
      rlog('trace', 'User fetched', { username: name, link: entry.link, comment: entry.comment, created: entry.created, isSuspended: entry.isSuspended });
      // Reset consecutive 429 on success
      if (consecutive429 > 0) {
        consecutive429 = 0;
        saveTokenBucket();
      }
    } catch (e) {
      const status = e.status || 0;
      // Branch on HTTP status
      if (status === 404) {
        // 404 -> deleted: cache as no_data/suspended, no retry
        rlog('trace', 'User deleted (404)', { username: name });
        const entry = {
          link: 0,
          comment: 0,
          created: 0,
          isSuspended: true,
          isEmployee: false,
          isMod: false,
          verified: false,
          ts: now
        };
        results[name] = entry;
        updates[key] = entry;
      } else if (status === 429) {
        // 429 -> rate limited: NEVER cache as dead, requeue for later
        rlog('warn', 'Rate limited (429), backing off', { username: name, status: 429 });
        inflightUsernames.delete(key); // allow requeue
        failed.push(name); // mark for retry

        // Parse Retry-After header (seconds) if present
        let retryAfterSec = 60;
        if (e.response?.headers) {
          const retryAfter = e.response.headers.get('Retry-After');
          if (retryAfter) {
            const parsed = parseInt(retryAfter, 10);
            if (!isNaN(parsed) && parsed > 0) retryAfterSec = parsed;
          }
        }

        // Exponential backoff: min(60s * 2^consecutive, 5min), but honor Retry-After
        consecutive429++;
        const backoffSec = Math.min(retryAfterSec, Math.min(60 * Math.pow(2, consecutive429 - 1), 5 * 60));
        rateLimitedUntil = Date.now() + backoffSec * 1000;
        // Drain tokens to 0 to stop new requests
        tokenBucket.tokens = 0;
        saveTokenBucket();
        scheduleBackoffAlarms();

        rlog('warn', '429 cooldown set', { username: name, consecutive429, cooldownSec: backoffSec, rateLimitedUntil });
      } else if (status >= 500 || status === 0) {
        // 5xx or network error -> retry once via requeue, no caching
        rlog('warn', 'Fetch failed, will retry', { username: name, status, message: e.message });
        inflightUsernames.delete(key); // allow requeue
        failed.push(name); // mark for retry
        // Don't cache, don't add to results - will be retried next batch
      } else {
        // Other status (e.g., 403) -> treat as no_data but don't retry aggressively
        rlog('warn', 'Fetch failed with status', { username: name, status, message: e.message });
        const entry = {
          link: 0,
          comment: 0,
          created: 0,
          isSuspended: true,
          isEmployee: false,
          isMod: false,
          verified: false,
          ts: now
        };
        results[name] = entry;
        updates[key] = entry;
      }
    } finally {
      // Only keep in inflight if we successfully processed or cached as dead
      // For 429/5xx, we already deleted from inflight above to allow requeue
    }
  }

  for (const [key, value] of Object.entries(updates)) {
    userCache.set(key, value);
  }
  await saveUsersCache(updates);

  return { results, failed }; // failed = usernames that hit 429/5xx and should be retried
}

async function saveUsersCache(updates) {
  try {
    await DB.usersPutMultiple(updates);
  } catch (e) {
    rlog('error', 'Save users cache error:', e);
  }
}

async function saveVerdictCache(updates) {
  try {
    await DB.verdictsPutMultiple(updates);
  } catch (e) {
    rlog('error', 'Save verdicts cache error:', e);
  }
}

function scoreUser(userData, feedRepetitionCount = 0) {
  const signals = [];
  let score = 0;

  const { link, comment, created, isSuspended } = userData;
  const totalKarma = link + comment;
  const ageDays = Math.max(1, (Date.now() / 1000 - created) / 86400);

  if (ageDays < 7) {
    return { score: 0, signals: ['age_lt_7d'], allow: true };
  }

  if (isSuspended || totalKarma === 0) {
    return { score: 0, signals: isSuspended ? ['suspended'] : ['no_data'], allow: true };
  }

  if (totalKarma >= settingsCache.thresholds.minKarma) {
    score += 1;
    signals.push('high_karma');
  }

  const velocityDenominator = Math.max(ageDays, 90);
  const velocity = totalKarma / velocityDenominator;
  if (velocity >= settingsCache.thresholds.velocityPerDay) {
    score += 1;
    signals.push('high_velocity');
  }

  if (link >= settingsCache.thresholds.linkHeavyRatio * comment && link >= settingsCache.thresholds.linkHeavyMin) {
    score += 1;
    signals.push('link_heavy');
  }

  if (feedRepetitionCount >= settingsCache.thresholds.feedRepetition) {
    score += 1;
    signals.push('feed_repetition');
  }

  const username = userData.username || '';
  if (/^[A-Za-z]+[_\d]{2,}$/.test(username)) {
    score += 0.5;
    signals.push('generated_username');
  }

  return { score, signals, allow: false };
}

async function shouldSkipUser(username) {
  const key = username.toLowerCase();

  if (allowlistCache.has(key)) return true;

  const verdict = await getVerdictEntry(username);
  if (verdict && verdict.verdict === 'restored') return true;

  return false;
}

// In-memory CSRF token from content script (never persisted/logged)
let latestCsrfToken = null;

// Fetch redditorId (authorId) from user cache or API
async function getAuthorId(username) {
  const key = username.toLowerCase();
  const cached = userCache.get(key);
  if (cached?.authorId) {
    return cached.authorId;
  }
  // Fallback: fetch user data to get authorId
  try {
    const user = await fetchUserSingle(username);
    const authorId = user?.id; // about.json returns {id: "t2_...", name: "..."}
    if (authorId) {
      // Update cache
      if (cached) {
        cached.authorId = authorId;
        await saveUsersCache({ [key]: cached });
      }
      return authorId;
    }
  } catch (e) {
    rlog('debug', 'Failed to fetch authorId', { username, error: e.message });
  }
  return null;
}

// Check if we're in mutation cooldown
function isMutationLimited() {
  return Date.now() < mutationLimitedUntil;
}

// Set mutation cooldown with exponential backoff
function setMutationCooldown() {
  consecutiveMutationLimited++;
  const backoffSec = Math.min(60 * Math.pow(2, consecutiveMutationLimited - 1), 5 * 60);
  mutationLimitedUntil = Date.now() + backoffSec * 1000;
  saveTokenBucket();
  scheduleBackoffAlarms();
  rlog('warn', 'Mutation rate limit cooldown set', { consecutive: consecutiveMutationLimited, backoffSec, mutationLimitedUntil });
}

// Reset mutation cooldown on success
function resetMutationCooldown() {
  if (consecutiveMutationLimited > 0) {
    consecutiveMutationLimited = 0;
    mutationLimitedUntil = 0;
    saveTokenBucket();
    scheduleBackoffAlarms(); // Clear the alarm
  }
}

// Detect GraphQL rate limit error in response
function isGraphQLRateLimited(data) {
  if (!data?.errors || !Array.isArray(data.errors)) return false;
  return data.errors.some(err =>
    err.extensions?.code === 'RATE_LIMITED' ||
    (typeof err.message === 'string' && err.message.toLowerCase().includes('too many requests'))
  );
}

// Empty errors array (errors: []) means success — [] is truthy in JS so !data.errors is wrong
function hasGraphQLErrors(data) {
  if (Array.isArray(data?.errors)) return data.errors.length > 0;
  return !!data?.errors;
}

// Extract a human-readable error from a GraphQL response body.
// GraphQL always returns HTTP 200, so bare status is meaningless — the reason lives in
// top-level errors[] or nested mutation payload errors / ok:false.
function getGraphQLErrorMessage(data) {
  try {
    if (Array.isArray(data?.errors) && data.errors.length > 0) {
      const first = data.errors[0];
      if (typeof first?.message === 'string' && first.message) return first.message.slice(0, 300);
      return JSON.stringify(first).slice(0, 300);
    }
    const payload = data?.data;
    if (payload && typeof payload === 'object') {
      for (const key of Object.keys(payload)) {
        const node = payload[key];
        if (!node || typeof node !== 'object') continue;
        const nested = node.errors;
        if (nested && (!Array.isArray(nested) || nested.length > 0)) {
          const list = Array.isArray(nested) ? nested : [nested];
          const f = list[0];
          if (typeof f === 'string' && f) return f.slice(0, 300);
          if (typeof f?.message === 'string' && f.message) return f.message.slice(0, 300);
          return `mutation ${key} failed: ${JSON.stringify(f).slice(0, 200)}`;
        }
        if (node.ok === false) return `mutation ${key} returned ok:false`;
      }
    }
  } catch (e) { /* ignore stringify issues */ }
  return null;
}

// Direct fetch for mutations — bypasses token bucket queue (lookup lane)
// Only gate is mutation cooldown (mutationLimitedUntil). Returns response with .status/.response on error.
async function mutationFetch(url, options = {}) {
  const now = Date.now();
  if (now < mutationLimitedUntil) {
    const err = new Error('Mutation cooldown active');
    err.status = 429;
    err.retrySec = Math.ceil((mutationLimitedUntil - now) / 1000);
    throw err;
  }
  rlog('trace', 'mutation direct fetch start', { url: url.replace(/https:\/\/[^/]+\//, ''), method: options.method || 'GET' });
  try {
    const response = await fetch(url, {
      ...options,
      credentials: 'include'
    });
    if (!response.ok) {
      const err = new Error(`HTTP ${response.status}: ${response.statusText}`);
      err.status = response.status;
      err.response = response;
      throw err;
    }
    rlog('trace', 'mutation direct fetch success', { status: response.status });
    return response;
  } catch (e) {
    if (!e.status) {
      e.status = 0;
    }
    rlog('trace', 'mutation direct fetch error', { status: e.status, message: e.message });
    throw e;
  }
}

// GraphQL block via /svc/shreddit/graphql
// Tries SW fetch first; if 403 HTML (Origin mismatch), falls back to content script same-origin fetch
async function blockUserGraphQL(username, redditorId) {
  // Check mutation cooldown
  if (isMutationLimited()) {
    const retrySec = Math.ceil((mutationLimitedUntil - Date.now()) / 1000);
    rlog('warn', 'Manual block skipped: mutation cooldown active', { username, redditorId, retrySec });
    return { success: false, status: 'mutation_cooldown', rateLimited: true, retrySec };
  }

  const csrfToken = latestCsrfToken;
  if (!csrfToken) {
    rlog('warn', 'No csrfToken available for GraphQL block', { username, redditorId });
    return { success: false, status: 'no_csrf' };
  }

  const url = 'https://www.reddit.com/svc/shreddit/graphql';
  const body = {
    operation: 'UpdateRedditorBlockState',
    variables: {
      input: {
        redditorId,
        blockState: 'BLOCKED'
      }
    },
    csrf_token: csrfToken
  };

  rlog('info', 'Attempting GraphQL block (SW)', { username, redditorId, hasCsrf: !!csrfToken });

  // Try SW fetch first (direct mutation fetch, bypasses token bucket)
  try {
    const response = await mutationFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await response.json();

    // Check for GraphQL rate limit (200 with errors.extensions.code === "RATE_LIMITED")
    if (isGraphQLRateLimited(data)) {
      rlog('warn', 'GraphQL rate limited (200)', { username, redditorId, errors: data.errors });
      setMutationCooldown();
      return { success: false, status: response.status, rateLimited: true, retrySec: Math.ceil((mutationLimitedUntil - Date.now()) / 1000) };
    }

    const success = response.ok && !hasGraphQLErrors(data);
    if (success) {
      resetMutationCooldown();
      rlog('info', 'GraphQL block succeeded (SW)', { username, redditorId });
      return { success: true, status: response.status };
    }
    // If 403 or HTML response (Origin mismatch), trigger fallback
    const isHtml = response.headers.get('content-type')?.includes('text/html');
    if (response.status === 403 || isHtml) {
      rlog('warn', 'GraphQL block 403/HTML, falling back to content script', { username, redditorId, status: response.status, contentType: response.headers.get('content-type') });
      return await blockUserGraphQLContentScript(username, redditorId, csrfToken);
    }
    rlog('warn', `GraphQL block failed (SW) u/${username}. Reason: ${getGraphQLErrorMessage(data) || `HTTP ${response.status}`}.`, { username, redditorId, status: response.status, hasErrors: hasGraphQLErrors(data) });
    return { success: false, status: response.status, error: getGraphQLErrorMessage(data) || `HTTP ${response.status}` };
  } catch (e) {
    rlog('warn', 'GraphQL block error (SW), falling back to content script', { username, redditorId, error: e.message });
    return await blockUserGraphQLContentScript(username, redditorId, csrfToken);
  }
}

// Fallback: send PERFORM_BLOCK message to content script for same-origin fetch
async function blockUserGraphQLContentScript(username, redditorId, csrfToken) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({
      type: 'PERFORM_BLOCK',
      username,
      redditorId,
      csrfToken
    }, (response) => {
      if (chrome.runtime.lastError || !response) {
        rlog('error', 'Content script block failed: no response', { username, redditorId, error: chrome.runtime.lastError?.message });
        resolve({ success: false, status: 'no_response' });
      } else if (response.success) {
        rlog('info', 'GraphQL block succeeded (content script)', { username, redditorId, status: response.status });
        resolve({ success: true, status: response.status });
      } else {
        rlog('warn', 'GraphQL block failed (content script)', { username, redditorId, status: response.status, error: response.error, rateLimited: response.rateLimited });
        // Pass through rateLimited and retrySec
        resolve({ success: false, status: response.status || 'error', error: response.error, rateLimited: response.rateLimited, retrySec: response.retrySec });
      }
    });
  });
}

// Mute subreddit via GraphQL
async function muteSubredditGraphQL(subredditId, csrfToken) {
  // Check mutation cooldown
  if (isMutationLimited()) {
    const retrySec = Math.ceil((mutationLimitedUntil - Date.now()) / 1000);
    rlog('warn', 'Mute subreddit skipped: mutation cooldown active', { subredditId, retrySec });
    return { success: false, status: 'mutation_cooldown', rateLimited: true, retrySec };
  }

  if (!csrfToken) {
    rlog('warn', 'No csrfToken available for GraphQL mute', { subredditId });
    return { success: false, status: 'no_csrf' };
  }

  const url = 'https://www.reddit.com/svc/shreddit/graphql';
  const body = {
    operation: 'UpdateSubredditMuteSettings',
    variables: {
      input: {
        subredditId
      }
    },
    csrf_token: csrfToken
  };

  rlog('info', 'Attempting GraphQL mute subreddit (SW)', { subredditId, hasCsrf: !!csrfToken });

  try {
    const response = await mutationFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await response.json();

    if (isGraphQLRateLimited(data)) {
      rlog('warn', 'GraphQL rate limited (200) on mute', { subredditId, errors: data.errors });
      setMutationCooldown();
      return { success: false, status: response.status, rateLimited: true, retrySec: Math.ceil((mutationLimitedUntil - Date.now()) / 1000) };
    }

    const success = response.ok && !hasGraphQLErrors(data);
    if (success) {
      resetMutationCooldown();
      rlog('info', 'GraphQL mute succeeded (SW)', { subredditId });
      return { success: true, status: response.status };
    }
    const isHtml = response.headers.get('content-type')?.includes('text/html');
    if (response.status === 403 || isHtml) {
      rlog('warn', 'GraphQL mute 403/HTML, falling back to content script', { subredditId, status: response.status, contentType: response.headers.get('content-type') });
      return await muteSubredditGraphQLContentScript(subredditId, csrfToken);
    }
    rlog('warn', `GraphQL mute failed (SW) ${subredditId}. Reason: ${getGraphQLErrorMessage(data) || `HTTP ${response.status}`}.`, { subredditId, status: response.status, hasErrors: hasGraphQLErrors(data) });
    return { success: false, status: response.status, error: getGraphQLErrorMessage(data) || `HTTP ${response.status}` };
  } catch (e) {
    rlog('warn', 'GraphQL mute error (SW), falling back to content script', { subredditId, error: e.message });
    return await muteSubredditGraphQLContentScript(subredditId, csrfToken);
  }
}

// Unmute subreddit via GraphQL
async function unmuteSubredditGraphQL(subredditId, csrfToken) {
  // Check mutation cooldown
  if (isMutationLimited()) {
    const retrySec = Math.ceil((mutationLimitedUntil - Date.now()) / 1000);
    rlog('warn', 'Unmute subreddit skipped: mutation cooldown active', { subredditId, retrySec });
    return { success: false, status: 'mutation_cooldown', rateLimited: true, retrySec };
  }

  if (!csrfToken) {
    rlog('warn', 'No csrfToken available for GraphQL unmute', { subredditId });
    return { success: false, status: 'no_csrf' };
  }

  const url = 'https://www.reddit.com/svc/shreddit/graphql';
  const body = {
    operation: 'DeleteSubredditMuteSettings',
    variables: {
      input: {
        subredditId
      }
    },
    csrf_token: csrfToken
  };

  rlog('info', 'Attempting GraphQL unmute subreddit (SW)', { subredditId, hasCsrf: !!csrfToken });

  try {
    const response = await mutationFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await response.json();

    if (isGraphQLRateLimited(data)) {
      rlog('warn', 'GraphQL rate limited (200) on unmute', { subredditId, errors: data.errors });
      setMutationCooldown();
      return { success: false, status: response.status, rateLimited: true, retrySec: Math.ceil((mutationLimitedUntil - Date.now()) / 1000) };
    }

    const success = response.ok && !hasGraphQLErrors(data);
    if (success) {
      resetMutationCooldown();
      rlog('info', 'GraphQL unmute succeeded (SW)', { subredditId });
      return { success: true, status: response.status };
    }
    const isHtml = response.headers.get('content-type')?.includes('text/html');
    if (response.status === 403 || isHtml) {
      rlog('warn', 'GraphQL unmute 403/HTML, falling back to content script', { subredditId, status: response.status, contentType: response.headers.get('content-type') });
      return await unmuteSubredditGraphQLContentScript(subredditId, csrfToken);
    }
    rlog('warn', `GraphQL unmute failed (SW) ${subredditId}. Reason: ${getGraphQLErrorMessage(data) || `HTTP ${response.status}`}.`, { subredditId, status: response.status, hasErrors: hasGraphQLErrors(data) });
    return { success: false, status: response.status, error: getGraphQLErrorMessage(data) || `HTTP ${response.status}` };
  } catch (e) {
    rlog('warn', 'GraphQL unmute error (SW), falling back to content script', { subredditId, error: e.message });
    return await unmuteSubredditGraphQLContentScript(subredditId, csrfToken);
  }
}

// Fallback: send MUTE_SUB to content script for same-origin fetch
async function muteSubredditGraphQLContentScript(subredditId, csrfToken) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({
      type: 'PERFORM_MUTE_SUB',
      subredditId,
      csrfToken
    }, (response) => {
      if (chrome.runtime.lastError || !response) {
        rlog('error', 'Content script mute failed: no response', { subredditId, error: chrome.runtime.lastError?.message });
        resolve({ success: false, status: 'no_response' });
      } else if (response.success) {
        rlog('info', 'GraphQL mute succeeded (content script)', { subredditId, status: response.status });
        resolve({ success: true, status: response.status });
      } else {
        rlog('warn', 'GraphQL mute failed (content script)', { subredditId, status: response.status, error: response.error, rateLimited: response.rateLimited });
        resolve({ success: false, status: response.status || 'error', error: response.error, rateLimited: response.rateLimited, retrySec: response.retrySec });
      }
    });
  });
}

// Fallback: send UNMUTE_SUB to content script for same-origin fetch
async function unmuteSubredditGraphQLContentScript(subredditId, csrfToken) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({
      type: 'PERFORM_UNMUTE_SUB',
      subredditId,
      csrfToken
    }, (response) => {
      if (chrome.runtime.lastError || !response) {
        rlog('error', 'Content script unmute failed: no response', { subredditId, error: chrome.runtime.lastError?.message });
        resolve({ success: false, status: 'no_response' });
      } else if (response.success) {
        rlog('info', 'GraphQL unmute succeeded (content script)', { subredditId, status: response.status });
        resolve({ success: true, status: response.status });
      } else {
        rlog('warn', 'GraphQL unmute failed (content script)', { subredditId, status: response.status, error: response.error, rateLimited: response.rateLimited });
        resolve({ success: false, status: response.status || 'error', error: response.error, rateLimited: response.rateLimited, retrySec: response.retrySec });
      }
    });
  });
}

async function logAction(username, signals, mode, verdict) {
  try {
    await DB.blocklogAdd({ user: username, signals, mode, verdict, timestamp: Date.now() });

    // Only count watch/hidden as "hidden" — allow/restored are not hidden
    // 'hidden' replaces soft+hard for local treatment
    if (['watch', 'hidden'].includes(verdict)) {
      statsCache.hiddenToday++;
      await saveStats();
    }

    await checkKillSwitch(await DB.blocklogGetAll());
  } catch (e) {
    rlog('error', 'Log action error:', e);
  }
}

async function checkKillSwitch(log) {
  const now = Date.now();
  const dayAgo = now - 24 * 60 * 60 * 1000;

  const recentActions = log.filter(entry => entry.timestamp > dayAgo);
  const restores = recentActions.filter(entry => entry.verdict === 'restored').length;

  if (recentActions.length > 0 && restores / recentActions.length > 0.2) {
    settingsCache.paused = true;
    await saveSettings();
    await chrome.action.setBadgeText({ text: 'PAUSED' });
    await chrome.action.setBadgeBackgroundColor({ color: '#ff0000' });
    rlog('warn', 'Kill-switch activated: >20% restores in 24h', { recentActions: recentActions.length, restores });
  }
}

async function saveSettings() {
  try {
    await DB.kvSet(STORAGE_KEYS.SETTINGS, settingsCache);
  } catch (e) {
    rlog('error', 'Save settings error:', e);
  }
}

async function saveStats() {
  try {
    await DB.kvSet(STORAGE_KEYS.STATS, statsCache);
  } catch (e) {
    rlog('error', 'Save stats error:', e);
  }
}

async function saveAllowlist() {
  try {
    await DB.kvSet(STORAGE_KEYS.ALLOWLIST, Array.from(allowlistCache));
  } catch (e) {
    rlog('error', 'Save allowlist error:', e);
  }
}

async function saveMutedSubs() {
  try {
    await DB.kvSet(STORAGE_KEYS.MUTED_SUBS, Array.from(mutedSubsCache.values()));
  } catch (e) {
    rlog('error', 'Save muted subs error:', e);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      switch (message.type) {
        case 'CHECK_USERS': {
          const { usernames, feedRepetition, authorIds = {}, csrfToken = null } = message;

          // 1. Dedupe incoming usernames case-insensitively
          const seen = new Set();
          const uniqueUsernames = [];
          for (const u of usernames) {
            const key = u.toLowerCase();
            if (!seen.has(key)) {
              seen.add(key);
              uniqueUsernames.push(u);
            }
          }
          rlog('info', 'CHECK_USERS received', { received: usernames.length, unique: uniqueUsernames.length, usernames: uniqueUsernames.slice(0, 10), feedRepetition, authorIds: authorIds ? Object.keys(authorIds) : [], hasCsrf: !!csrfToken });

          // Store latest csrfToken in memory for block fallback (never persisted to storage/logs)
          if (csrfToken) {
            latestCsrfToken = csrfToken;
          }

          const results = {};
          const { results: userDataMap, failed } = await getUserData(uniqueUsernames);
          const failedSet = new Set(failed.map(u => u.toLowerCase()));
          const now = Date.now();

          // Cache authorIds in userCache for later block use
          if (authorIds) {
            for (const [username, authorId] of Object.entries(authorIds)) {
              const key = username.toLowerCase();
              const cached = userCache.get(key);
              if (cached && !cached.authorId) {
                cached.authorId = authorId;
                // Don't await to avoid slowing down the loop
                saveUsersCache({ [key]: cached });
              }
            }
          }

          for (const username of uniqueUsernames) {
            const key = username.toLowerCase();

            // Skip failed usernames (429/5xx) - will be retried on next CHECK_USERS
            if (failedSet.has(key)) {
              rlog('trace', 'Skipping failed username (429/5xx), will retry', { username });
              // Do NOT increment checkedToday, do NOT cache verdict
              continue;
            }

            // 2. Cache-first: check verdictCache via lazy on-demand read with TTL
            const cachedVerdict = await getVerdictEntry(username);
            if (cachedVerdict) {
              // Retry path: for 'hidden' verdicts with failed/unknown/unattempted blockStatus
              // in hard mode, re-attempt block. 'unknown' = legacy migrated verdicts that never got an
              // attempt; 'not_attempted' = hidden while in soft mode (or hard without opt-in) before the
              // user switched to hard+opt-in. Only if not already blocked, not in daily cap cooldown,
              // and not already inflight.
              const blockState = cachedVerdict.blockStatus?.state;
              const needsRetry = cachedVerdict.verdict === 'hidden' &&
                (blockState === 'failed' || blockState === 'unknown' || blockState === 'not_attempted') &&
                cachedVerdict.blockStatus?.status !== 'daily_cap' &&
                settingsCache.mode === 'hard' &&
                settingsCache.hardBlockEnabled &&
                !inflightUsernames.has(key);

              if (needsRetry) {
                rlog('info', 'Retrying failed block for hidden verdict', { username, priorBlockStatus: cachedVerdict.blockStatus });
                // Don't return cached - let it fall through to re-score and re-attempt block
              } else {
                rlog('trace', 'Cache hit, returning verdict', { username, verdict: cachedVerdict.verdict, signals: cachedVerdict.signals, ageMs: now - cachedVerdict.ts, blockStatus: cachedVerdict.blockStatus });
                results[username] = cachedVerdict;
                // Do NOT increment checkedToday on cache hit
                continue;
              }
            }

            // 3. Skip allowlisted/restored/no-data (these still go to verdictCache but not blocklog)
            if (await shouldSkipUser(username)) {
              const allowEntry = { verdict: 'allow', signals: ['allowlisted'], score: 0, ts: now };
              verdictCache.set(key, allowEntry);
              await saveVerdictCache({ [key]: allowEntry });
              results[username] = allowEntry;
              rlog('trace', 'User skipped (allowlisted/restored)', { username });
              statsCache.checkedToday++;
              continue;
            }

            const data = userDataMap[username];

            if (!data) {
              const noDataEntry = { verdict: 'allow', signals: ['no_data'], score: 0, ts: now };
              verdictCache.set(key, noDataEntry);
              await saveVerdictCache({ [key]: noDataEntry });
              results[username] = noDataEntry;
              rlog('trace', 'User skipped (no data)', { username });
              statsCache.checkedToday++;
              continue;
            }

            data.username = username;
            const { score, signals, allow } = scoreUser(data, feedRepetition[username] || 0);

            let verdict = 'allow';
            let blockStatus = { state: 'not_attempted', ts: now };
            if (!allow && score >= settingsCache.thresholds.blockThreshold) {
              if (settingsCache.mode === 'watch') {
                verdict = 'watch';
              } else if (settingsCache.mode === 'soft' || (settingsCache.mode === 'hard' && settingsCache.hardBlockEnabled)) {
                // Both soft and hard (with hardBlockEnabled) produce local 'hidden' treatment
                verdict = 'hidden';
                // Only attempt GraphQL block in hard mode with hardBlockEnabled
                if (settingsCache.mode === 'hard' && settingsCache.hardBlockEnabled) {
                  const authorId = authorIds?.[username] || data.authorId || (await getAuthorId(username));
                  if (authorId) {
                    const blockResult = await blockUserGraphQL(username, authorId);
                    if (blockResult.success) {
                      blockStatus = { state: 'blocked', ts: now, status: blockResult.status };
                    } else {
                      // Determine if it's a daily cap failure vs other failure
                      const isDailyCap = blockResult.rateLimited &&
                        (blockResult.retrySec && blockResult.retrySec > 300); // >5min suggests daily cap
                      if (isDailyCap) {
                        blockStatus = { state: 'failed', ts: now, status: 'daily_cap', retrySec: blockResult.retrySec };
                        // Set long cooldown (~24h) for daily cap
                        mutationLimitedUntil = Date.now() + 24 * 60 * 60 * 1000;
                        consecutiveMutationLimited = 99; // sentinel for daily cap
                        saveTokenBucket();
                        scheduleBackoffAlarms();
                        rlog('warn', 'Daily block cap hit, 24h cooldown set', { username, redditorId: authorId, retrySec: blockResult.retrySec });
                      } else {
                        blockStatus = { state: 'failed', ts: now, status: blockResult.status || 'error', retrySec: blockResult.retrySec };
                      }
                      rlog('warn', 'GraphQL block failed, local verdict hidden', { username, redditorId: authorId, status: blockResult.status, blockStatus });
                    }
                  } else {
                    blockStatus = { state: 'failed', ts: now, status: 'no_authorId' };
                    rlog('warn', 'No redditorId available for block, local verdict hidden', { username });
                  }
                } else {
                  // Soft mode or hard without hardBlockEnabled - no block attempt
                  blockStatus = { state: 'not_attempted', ts: now };
                }
              }
            }

            const verdictEntry = { verdict, signals, score, ts: now, blockStatus };

            // 4. Transition-only logging: compare with prior cached verdict
            // For 'hidden' verdicts, also consider blockStatus transition
            const prior = verdictCache.get(key);
            const priorBlockStatus = prior?.blockStatus?.state;
            const shouldLog = !prior ||
              prior.verdict !== verdict ||
              (['watch', 'hidden'].includes(verdict) && JSON.stringify(prior.signals) !== JSON.stringify(signals)) ||
              (verdict === 'hidden' && priorBlockStatus && priorBlockStatus !== blockStatus.state);

            verdictCache.set(key, verdictEntry);
            await saveVerdictCache({ [key]: verdictEntry });

            // 5. Only log to blocklog on transition AND only for watch/hidden (never allow/allowlisted/no_data)
            if (shouldLog && ['watch', 'hidden'].includes(verdict)) {
              await logAction(username, signals, settingsCache.mode, verdict);
            } else if (shouldLog) {
              rlog('trace', 'Transition but verdict not loggable', { username, verdict, prior: prior?.verdict });
            } else {
              rlog('trace', 'No transition, skipping log', { username, verdict });
            }

            results[username] = verdictEntry;
            statsCache.checkedToday++; // Only on fresh scoring

            rlog('trace', 'User scored', { username, totalKarma: data.link + data.comment, ageDays: Math.max(1, Math.floor((Date.now() / 1000 - data.created) / 86400)), velocity: ((data.link + data.comment) / Math.max(90, (Date.now() / 1000 - data.created) / 86400)).toFixed(1), signals, score, verdict });
          }

          await saveStats();
          sendResponse({ results });
          break;
        }

        case 'GET_SETTINGS': {
          // Wait for fast init to complete so we return real settings, not defaults
          if (!settingsReady) {
            try {
              await initPromise;
            } catch (e) {
              rlog('error', 'GET_SETTINGS awaited initPromise error:', e);
            }
          }
          sendResponse({ settings: settingsCache, stats: statsCache });
          break;
        }

        case 'UPDATE_SETTINGS': {
          settingsCache = { ...settingsCache, ...message.settings };
          await saveSettings();
          rlog('info', 'Settings updated', message.settings);
          // Broadcast updated settings to all content scripts so they pick up changes without reload
          try {
            const tabs = await chrome.tabs.query({ url: ['*://www.reddit.com/*'] });
            for (const tab of tabs) {
              chrome.tabs.sendMessage(tab.id, {
                type: 'SETTINGS_UPDATED',
                settings: settingsCache
              }).catch(() => { /* tab may not have content script */ });
            }
          } catch (e) {
            rlog('debug', 'Settings broadcast error (non-fatal)', { error: e.message });
          }
          sendResponse({ success: true });
          break;
        }

        case 'GET_ALLOWLIST': {
          sendResponse({ allowlist: Array.from(allowlistCache) });
          break;
        }

        case 'ADD_ALLOWLIST': {
          allowlistCache.add(message.username.toLowerCase());
          await saveAllowlist();
          sendResponse({ success: true });
          break;
        }

        case 'REMOVE_ALLOWLIST': {
          allowlistCache.delete(message.username.toLowerCase());
          await saveAllowlist();
          sendResponse({ success: true });
          break;
        }

        case 'GET_BLOCKLOG': {
          const log = await DB.blocklogGetAll();
          sendResponse({ log });
          break;
        }

        case 'RESTORE_USER': {
          const { username } = message;
          const key = username.toLowerCase();
          verdictCache.set(key, { verdict: 'restored', signals: [], score: 0, ts: Date.now() });
          await saveVerdictCache({ [key]: verdictCache.get(key) });
          await logAction(username, [], settingsCache.mode, 'restored');
          sendResponse({ success: true });
          break;
        }

        case 'EXPORT_DATA': {
          const data = await DB.exportAllData();
          sendResponse({ data });
          break;
        }

        case 'IMPORT_DATA': {
          await DB.importAllData(message.data);
          // Clear in-memory caches; lazy on-demand reads will repopulate from IDB
          userCache.clear();
          verdictCache.clear();
          const allowlistData = await DB.kvGet('allowlist');
          if (allowlistData) {
            allowlistCache = new Set(allowlistData);
          }
          const settingsData = await DB.kvGet('settings');
          if (settingsData) {
            settingsCache = { ...DEFAULT_SETTINGS, ...settingsData };
          }
          sendResponse({ success: true });
          break;
        }

        case 'CLEAR_CACHES': {
          userCache.clear();
          verdictCache.clear();
          inflightUsernames.clear();
          await Promise.all([
            DB.usersClear(),
            DB.verdictsClear()
          ]);
          rlog('info', 'Caches cleared');
          sendResponse({ success: true });
          break;
        }

        case 'MANUAL_BLOCK': {
          const { username, redditorId, csrfToken } = message;
          // Adopt CSRF token from content script if we don't have one yet (never overwrite valid with empty)
          if (!latestCsrfToken && typeof csrfToken === 'string' && csrfToken) {
            latestCsrfToken = csrfToken;
          }
          rlog('info', 'Manual block requested', { username, redditorId, hasCsrf: !!latestCsrfToken });

          const result = await blockUserGraphQL(username, redditorId);
          if (result.success) {
            // Log as manual verdict for kill-switch/restore
            await logAction(username, ['manual'], 'manual', 'manual');
            // Update stats
            statsCache.checkedToday++;
            statsCache.hiddenToday++;
            await saveStats();
            rlog('info', 'Manual block succeeded', { username, redditorId });
            sendResponse({ success: true, username, redditorId, status: result.status });
          } else {
            rlog('warn', `Manual block failed u/${username}. Reason: ${result.error || result.status || 'unknown'}.`, { username, redditorId, status: result.status, error: result.error, rateLimited: result.rateLimited });
            // Pass through error + rateLimited and retrySec for friendly toast
            sendResponse({ success: false, username, redditorId, status: result.status, error: result.error, rateLimited: result.rateLimited, retrySec: result.retrySec });
          }
          break;
        }

        case 'MUTE_SUB': {
          const { subredditId, subredditName, csrfToken } = message;
          // Adopt CSRF token from content script if we don't have one yet (never overwrite valid with empty)
          if (!latestCsrfToken && typeof csrfToken === 'string' && csrfToken) {
            latestCsrfToken = csrfToken;
          }
          rlog('info', 'Mute subreddit requested', { subredditId, subredditName, hasCsrf: !!latestCsrfToken });

          const result = await muteSubredditGraphQL(subredditId, latestCsrfToken);
          if (result.success) {
            // Persist muted subreddit
            const entry = { id: subredditId, name: subredditName, ts: Date.now() };
            mutedSubsCache.set(subredditId, entry);
            await saveMutedSubs();
            // Log for kill-switch/restore
            await logAction(subredditName, ['muted'], 'manual', 'muted');
            // Update stats
            statsCache.checkedToday++;
            statsCache.hiddenToday++;
            await saveStats();
            rlog('info', 'Mute subreddit succeeded', { subredditId, subredditName });
            sendResponse({ success: true, subredditId, subredditName, status: result.status });
          } else {
            rlog('warn', `Mute subreddit failed ${subredditName}. Reason: ${result.error || result.status || 'unknown'}.`, { subredditId, subredditName, status: result.status, error: result.error, rateLimited: result.rateLimited });
            sendResponse({ success: false, subredditId, subredditName, status: result.status, error: result.error, rateLimited: result.rateLimited, retrySec: result.retrySec });
          }
          break;
        }

        case 'UNMUTE_SUB': {
          const { subredditId, subredditName, csrfToken } = message;
          // Adopt CSRF token from content script if we don't have one yet (never overwrite valid with empty)
          if (!latestCsrfToken && typeof csrfToken === 'string' && csrfToken) {
            latestCsrfToken = csrfToken;
          }
          rlog('info', 'Unmute subreddit requested', { subredditId, subredditName, hasCsrf: !!latestCsrfToken });

          const result = await unmuteSubredditGraphQL(subredditId, latestCsrfToken);
          if (result.success) {
            // Remove from muted subs
            mutedSubsCache.delete(subredditId);
            await saveMutedSubs();
            // Log for restore
            await logAction(subredditName, ['unmuted'], 'manual', 'unmuted');
            rlog('info', 'Unmute subreddit succeeded', { subredditId, subredditName });
            sendResponse({ success: true, subredditId, subredditName, status: result.status });
          } else {
            rlog('warn', `Unmute subreddit failed ${subredditName}. Reason: ${result.error || result.status || 'unknown'}.`, { subredditId, subredditName, status: result.status, error: result.error, rateLimited: result.rateLimited });
            sendResponse({ success: false, subredditId, subredditName, status: result.status, error: result.error, rateLimited: result.rateLimited, retrySec: result.retrySec });
          }
          break;
        }

        case 'GET_MUTED_SUBS': {
          sendResponse({ mutedSubs: Array.from(mutedSubsCache.values()) });
          break;
        }

        case 'PERFORM_MUTE_SUB': {
          // Fallback: execute GraphQL mute from content script (same-origin)
          (async () => {
            try {
              const { subredditId, csrfToken } = message;
              const url = 'https://www.reddit.com/svc/shreddit/graphql';
              const body = {
                operation: 'UpdateSubredditMuteSettings',
                variables: {
                  input: {
                    subredditId
                  }
                },
                csrf_token: csrfToken
              };
              rlog('info', 'Content script performing GraphQL mute subreddit', { subredditId, hasCsrf: !!csrfToken });
              const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify(body)
              });
              const data = await response.json();

              // Detect GraphQL rate limit (200 with errors.extensions.code === "RATE_LIMITED")
              const isRateLimited = data?.errors?.some?.(err =>
                err.extensions?.code === 'RATE_LIMITED' ||
                (typeof err.message === 'string' && err.message.toLowerCase().includes('too many requests'))
              );

              const success = response.ok && !hasGraphQLErrors(data);
              if (isRateLimited) {
                rlog('warn', 'GraphQL rate limited (200) in content script on mute', { subredditId, errors: data.errors });
                sendResponse({ success: false, status: response.status, rateLimited: true });
              } else {
                rlog('info', 'Content script GraphQL mute result', { subredditId, status: response.ok ? 'ok' : 'failed', hasErrors: hasGraphQLErrors(data) });
                sendResponse({ success, status: response.status, error: success ? undefined : (getGraphQLErrorMessage(data) || (response.status !== 200 ? `HTTP ${response.status}` : 'unknown GraphQL error')) });
              }
            } catch (e) {
              rlog('error', 'Content script GraphQL mute error', { subredditId, error: e.message });
              sendResponse({ success: false, error: e.message });
            }
          })();
          return true; // async response
        }

        case 'PERFORM_UNMUTE_SUB': {
          // Fallback: execute GraphQL unmute from content script (same-origin)
          (async () => {
            try {
              const { subredditId, csrfToken } = message;
              const url = 'https://www.reddit.com/svc/shreddit/graphql';
              const body = {
                operation: 'DeleteSubredditMuteSettings',
                variables: {
                  input: {
                    subredditId
                  }
                },
                csrf_token: csrfToken
              };
              rlog('info', 'Content script performing GraphQL unmute subreddit', { subredditId, hasCsrf: !!csrfToken });
              const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify(body)
              });
              const data = await response.json();

              // Detect GraphQL rate limit (200 with errors.extensions.code === "RATE_LIMITED")
              const isRateLimited = data?.errors?.some?.(err =>
                err.extensions?.code === 'RATE_LIMITED' ||
                (typeof err.message === 'string' && err.message.toLowerCase().includes('too many requests'))
              );

              const success = response.ok && !hasGraphQLErrors(data);
              if (isRateLimited) {
                rlog('warn', 'GraphQL rate limited (200) in content script on unmute', { subredditId, errors: data.errors });
                sendResponse({ success: false, status: response.status, rateLimited: true });
              } else {
                rlog('info', 'Content script GraphQL unmute result', { subredditId, status: response.ok ? 'ok' : 'failed', hasErrors: hasGraphQLErrors(data) });
                sendResponse({ success, status: response.status, error: success ? undefined : (getGraphQLErrorMessage(data) || (response.status !== 200 ? `HTTP ${response.status}` : 'unknown GraphQL error')) });
              }
            } catch (e) {
              rlog('error', 'Content script GraphQL unmute error', { subredditId, error: e.message });
              sendResponse({ success: false, error: e.message });
            }
          })();
          return true; // async response
        }

        default:
          sendResponse({ error: 'Unknown message type' });
      }
    } catch (e) {
      rlog('error', 'Message handler error:', e);
      sendResponse({ error: e.message });
    }
  })();

  return true;
});

init();

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'dailyReset') {
    const today = new Date().toISOString().split('T')[0];
    if (statsCache.date !== today) {
      statsCache = { checkedToday: 0, date: today, hiddenToday: 0 };
      await saveStats();
    }
  } else if (alarm.name === 'rateLimitBackoff' || alarm.name === 'mutationLimitBackoff') {
    // Backoff expired - wake up and process queue
    rlog('trace', 'Backoff alarm fired, processing queue', { alarm: alarm.name });
    refillTokens();
    await processQueue();
  } else if (alarm.name === 'sweepExpired') {
    // Periodic expiry sweep for users/verdicts tables
    await sweepExpired();
  }
});

chrome.alarms.create('dailyReset', { periodInMinutes: 60 });
chrome.alarms.create('sweepExpired', { periodInMinutes: 60 });

chrome.action.setBadgeText({ text: settingsCache.paused ? 'PAUSED' : '' });
if (settingsCache.paused) {
  chrome.action.setBadgeBackgroundColor({ color: '#ff0000' });
}