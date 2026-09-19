// IndexedDB wrapper for Reddit Repost Guard
// MV3 Service Worker compatible, vanilla JS, defensive try/catch, no deps

const DB_NAME = 'repostGuard';
const DB_VERSION = 1;
const MIGRATED_FLAG_KEY = '_migrated_from_chrome_storage';

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onerror = () => {
        console.error('[RRG][db] IndexedDB open error:', request.error);
        reject(request.error);
      };

      request.onsuccess = () => {
        resolve(request.result);
      };

      request.onupgradeneeded = (event) => {
        const db = event.target.result;

        // Simple key-value store for settings, stats, tokenBucket, allowlist, pendingLookups, mutedSubs, migrated flag
        if (!db.objectStoreNames.contains('keyval')) {
          db.createObjectStore('keyval');
        }

        // Users store: key = username (lowercase), value = user record with ts
        // Index on ts for efficient TTL cleanup
        if (!db.objectStoreNames.contains('users')) {
          const usersStore = db.createObjectStore('users', { keyPath: 'username' });
          usersStore.createIndex('ts', 'ts', { unique: false });
        }

        // Verdicts store: key = username (lowercase), value = verdict record with ts
        // Index on ts for efficient TTL cleanup
        if (!db.objectStoreNames.contains('verdicts')) {
          const verdictsStore = db.createObjectStore('verdicts', { keyPath: 'username' });
          verdictsStore.createIndex('ts', 'ts', { unique: false });
        }

        // Blocklog store: auto-increment key, value = log entry with timestamp
        // Index on timestamp for efficient cap management (keep newest 500)
        if (!db.objectStoreNames.contains('blocklog')) {
          const blocklogStore = db.createObjectStore('blocklog', { keyPath: 'id', autoIncrement: true });
          blocklogStore.createIndex('timestamp', 'timestamp', { unique: false });
        }
      };
    } catch (e) {
      console.error('[RRG][db] openDB sync error:', e);
      reject(e);
    }
  });

  return dbPromise;
}

// Generic key-value operations (for settings, stats, tokenBucket, allowlist, pendingLookups, mutedSubs)
async function kvGet(key) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('keyval', 'readonly');
      const store = tx.objectStore('keyval');
      const request = store.get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] kvGet error:', e);
    return undefined;
  }
}

async function kvSet(key, value) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('keyval', 'readwrite');
      const store = tx.objectStore('keyval');
      const request = store.put(value, key);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] kvSet error:', e);
  }
}

async function kvRemove(key) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('keyval', 'readwrite');
      const store = tx.objectStore('keyval');
      const request = store.delete(key);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] kvRemove error:', e);
  }
}

async function kvGetMultiple(keys) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('keyval', 'readonly');
      const store = tx.objectStore('keyval');
      const results = {};
      let pending = keys.length;

      if (pending === 0) {
        resolve(results);
        return;
      }

      for (const key of keys) {
        const request = store.get(key);
        request.onsuccess = () => {
          if (request.result !== undefined) {
            results[key] = request.result;
          }
          pending--;
          if (pending === 0) resolve(results);
        };
        request.onerror = () => {
          pending--;
          if (pending === 0) resolve(results);
        };
      }
    });
  } catch (e) {
    console.error('[RRG][db] kvGetMultiple error:', e);
    return {};
  }
}

// Users store operations
async function usersGet(username) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('users', 'readonly');
      const store = tx.objectStore('users');
      const request = store.get(username.toLowerCase());
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] usersGet error:', e);
    return undefined;
  }
}

async function usersGetMultiple(usernames) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('users', 'readonly');
      const store = tx.objectStore('users');
      const results = {};
      let pending = usernames.length;

      if (pending === 0) {
        resolve(results);
        return;
      }

      for (const username of usernames) {
        const request = store.get(username.toLowerCase());
        request.onsuccess = () => {
          if (request.result !== undefined) {
            results[username.toLowerCase()] = request.result;
          }
          pending--;
          if (pending === 0) resolve(results);
        };
        request.onerror = () => {
          pending--;
          if (pending === 0) resolve(results);
        };
      }
    });
  } catch (e) {
    console.error('[RRG][db] usersGetMultiple error:', e);
    return {};
  }
}

async function usersPut(username, record) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('users', 'readwrite');
      const store = tx.objectStore('users');
      const recordWithKey = { ...record, username: username.toLowerCase() };
      const request = store.put(recordWithKey);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] usersPut error:', e);
  }
}

async function usersPutMultiple(records) {
  // records: { username: record }
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('users', 'readwrite');
      const store = tx.objectStore('users');
      let pending = Object.keys(records).length;

      if (pending === 0) {
        resolve();
        return;
      }

      for (const [username, record] of Object.entries(records)) {
        const recordWithKey = { ...record, username: username.toLowerCase() };
        const request = store.put(recordWithKey);
        request.onsuccess = () => {
          pending--;
          if (pending === 0) resolve();
        };
        request.onerror = () => {
          pending--;
          if (pending === 0) resolve();
        };
      }
    });
  } catch (e) {
    console.error('[RRG][db] usersPutMultiple error:', e);
  }
}

async function usersDeleteExpired(ttlMs) {
  // Delete users older than ttlMs using ts index
  try {
    const db = await openDB();
    const cutoff = Date.now() - ttlMs;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('users', 'readwrite');
      const store = tx.objectStore('users');
      const index = store.index('ts');
      const range = IDBKeyRange.upperBound(cutoff, true); // exclusive upper bound
      const request = index.openCursor(range);
      let deleted = 0;
      request.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor) {
          cursor.delete();
          deleted++;
          cursor.continue();
        } else {
          resolve(deleted);
        }
      };
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] usersDeleteExpired error:', e);
    return 0;
  }
}

async function usersGetAll() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('users', 'readonly');
      const store = tx.objectStore('users');
      const request = store.getAll();
      request.onsuccess = () => {
        const obj = {};
        for (const record of request.result) {
          obj[record.username] = record;
        }
        resolve(obj);
      };
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] usersGetAll error:', e);
    return {};
  }
}

async function usersClear() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('users', 'readwrite');
      const store = tx.objectStore('users');
      const request = store.clear();
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] usersClear error:', e);
  }
}

// Verdicts store operations
async function verdictsGet(username) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('verdicts', 'readonly');
      const store = tx.objectStore('verdicts');
      const request = store.get(username.toLowerCase());
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] verdictsGet error:', e);
    return undefined;
  }
}

async function verdictsGetMultiple(usernames) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('verdicts', 'readonly');
      const store = tx.objectStore('verdicts');
      const results = {};
      let pending = usernames.length;

      if (pending === 0) {
        resolve(results);
        return;
      }

      for (const username of usernames) {
        const request = store.get(username.toLowerCase());
        request.onsuccess = () => {
          if (request.result !== undefined) {
            results[username.toLowerCase()] = request.result;
          }
          pending--;
          if (pending === 0) resolve(results);
        };
        request.onerror = () => {
          pending--;
          if (pending === 0) resolve(results);
        };
      }
    });
  } catch (e) {
    console.error('[RRG][db] verdictsGetMultiple error:', e);
    return {};
  }
}

async function verdictsPut(username, record) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('verdicts', 'readwrite');
      const store = tx.objectStore('verdicts');
      const recordWithKey = { ...record, username: username.toLowerCase() };
      const request = store.put(recordWithKey);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] verdictsPut error:', e);
  }
}

async function verdictsPutMultiple(records) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('verdicts', 'readwrite');
      const store = tx.objectStore('verdicts');
      let pending = Object.keys(records).length;

      if (pending === 0) {
        resolve();
        return;
      }

      for (const [username, record] of Object.entries(records)) {
        const recordWithKey = { ...record, username: username.toLowerCase() };
        const request = store.put(recordWithKey);
        request.onsuccess = () => {
          pending--;
          if (pending === 0) resolve();
        };
        request.onerror = () => {
          pending--;
          if (pending === 0) resolve();
        };
      }
    });
  } catch (e) {
    console.error('[RRG][db] verdictsPutMultiple error:', e);
  }
}

async function verdictsDeleteExpired(ttlMs) {
  try {
    const db = await openDB();
    const cutoff = Date.now() - ttlMs;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('verdicts', 'readwrite');
      const store = tx.objectStore('verdicts');
      const index = store.index('ts');
      const range = IDBKeyRange.upperBound(cutoff, true);
      const request = index.openCursor(range);
      let deleted = 0;
      request.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor) {
          cursor.delete();
          deleted++;
          cursor.continue();
        } else {
          resolve(deleted);
        }
      };
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] verdictsDeleteExpired error:', e);
    return 0;
  }
}

async function verdictsGetAll() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('verdicts', 'readonly');
      const store = tx.objectStore('verdicts');
      const request = store.getAll();
      request.onsuccess = () => {
        const obj = {};
        for (const record of request.result) {
          obj[record.username] = record;
        }
        resolve(obj);
      };
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] verdictsGetAll error:', e);
    return {};
  }
}

async function verdictsClear() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('verdicts', 'readwrite');
      const store = tx.objectStore('verdicts');
      const request = store.clear();
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] verdictsClear error:', e);
  }
}

// Blocklog store operations
async function blocklogGetAll(limit = 500) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('blocklog', 'readonly');
      const store = tx.objectStore('blocklog');
      const index = store.index('timestamp');
      // Get newest first (reverse cursor on timestamp index)
      const request = index.openCursor(null, 'prev');
      const results = [];
      request.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor && results.length < limit) {
          results.push(cursor.value);
          cursor.continue();
        } else {
          resolve(results);
        }
      };
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] blocklogGetAll error:', e);
    return [];
  }
}

async function blocklogAdd(entry) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('blocklog', 'readwrite');
      const store = tx.objectStore('blocklog');
      const request = store.add({ ...entry, timestamp: entry.timestamp || Date.now() });
      request.onsuccess = () => {
        // After adding, enforce cap of 500 by removing oldest
        enforceBlocklogCap(500);
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] blocklogAdd error:', e);
  }
}

async function enforceBlocklogCap(maxEntries) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('blocklog', 'readwrite');
      const store = tx.objectStore('blocklog');
      const index = store.index('timestamp');
      // Get oldest entries first
      const request = index.openCursor();
      const toDelete = [];
      request.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor) {
          toDelete.push(cursor.primaryKey);
          cursor.continue();
        } else {
          // Delete excess entries (oldest first)
          const excess = toDelete.length - maxEntries;
          if (excess > 0) {
            let deleted = 0;
            for (let i = 0; i < excess; i++) {
              const delReq = store.delete(toDelete[i]);
              delReq.onsuccess = () => {
                deleted++;
                if (deleted === excess) resolve();
              };
              delReq.onerror = () => {
                deleted++;
                if (deleted === excess) resolve();
              };
            }
          } else {
            resolve();
          }
        }
      };
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] enforceBlocklogCap error:', e);
  }
}

async function blocklogClear() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('blocklog', 'readwrite');
      const store = tx.objectStore('blocklog');
      const request = store.clear();
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] blocklogClear error:', e);
  }
}

// Migration: one-time copy from chrome.storage.local to IndexedDB
async function migrateFromChromeStorage() {
  try {
    // Check if already migrated
    const migrated = await kvGet(MIGRATED_FLAG_KEY);
    if (migrated) {
      return false; // Already migrated
    }

    // Check if chrome.storage.local has data
    const chromeData = await new Promise((resolve) => {
      chrome.storage.local.get(null, (data) => resolve(data));
    });

    if (!chromeData || Object.keys(chromeData).length === 0) {
      // No data to migrate, mark as migrated anyway
      await kvSet(MIGRATED_FLAG_KEY, true);
      return false;
    }

    console.log('[RRG][db] Starting migration from chrome.storage.local...');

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

    // Migrate users
    if (chromeData[STORAGE_KEYS.USERS]) {
      const users = chromeData[STORAGE_KEYS.USERS];
      const records = {};
      for (const [username, record] of Object.entries(users)) {
        records[username] = record;
      }
      await usersPutMultiple(records);
      console.log('[RRG][db] Migrated users:', Object.keys(records).length);
    }

    // Migrate verdicts
    if (chromeData[STORAGE_KEYS.VERDICTS]) {
      const verdicts = chromeData[STORAGE_KEYS.VERDICTS];
      const records = {};
      for (const [username, record] of Object.entries(verdicts)) {
        records[username] = record;
      }
      await verdictsPutMultiple(records);
      console.log('[RRG][db] Migrated verdicts:', Object.keys(records).length);
    }

    // Migrate blocklog (cap at 500, newest first)
    if (chromeData[STORAGE_KEYS.BLOCKLOG] && Array.isArray(chromeData[STORAGE_KEYS.BLOCKLOG])) {
      const log = chromeData[STORAGE_KEYS.BLOCKLOG].slice(0, 500);
      for (const entry of log) {
        await blocklogAdd(entry);
      }
      console.log('[RRG][db] Migrated blocklog entries:', log.length);
    }

    // Migrate allowlist
    if (chromeData[STORAGE_KEYS.ALLOWLIST]) {
      await kvSet('allowlist', chromeData[STORAGE_KEYS.ALLOWLIST]);
      console.log('[RRG][db] Migrated allowlist:', chromeData[STORAGE_KEYS.ALLOWLIST].length);
    }

    // Migrate settings
    if (chromeData[STORAGE_KEYS.SETTINGS]) {
      await kvSet('settings', chromeData[STORAGE_KEYS.SETTINGS]);
      console.log('[RRG][db] Migrated settings');
    }

    // Migrate stats
    if (chromeData[STORAGE_KEYS.STATS]) {
      await kvSet('stats', chromeData[STORAGE_KEYS.STATS]);
      console.log('[RRG][db] Migrated stats');
    }

    // Migrate tokenBucket
    if (chromeData[STORAGE_KEYS.TOKEN_BUCKET]) {
      await kvSet('tokenBucket', chromeData[STORAGE_KEYS.TOKEN_BUCKET]);
      console.log('[RRG][db] Migrated tokenBucket');
    }

    // Migrate mutedSubs
    if (chromeData[STORAGE_KEYS.MUTED_SUBS]) {
      await kvSet('mutedSubs', chromeData[STORAGE_KEYS.MUTED_SUBS]);
      console.log('[RRG][db] Migrated mutedSubs:', chromeData[STORAGE_KEYS.MUTED_SUBS].length);
    }

    // Migrate pendingLookups
    if (chromeData[STORAGE_KEYS.PENDING_LOOKUPS]) {
      await kvSet('pendingLookups', chromeData[STORAGE_KEYS.PENDING_LOOKUPS]);
      console.log('[RRG][db] Migrated pendingLookups:', chromeData[STORAGE_KEYS.PENDING_LOOKUPS].length);
    }

    // Mark migration complete
    await kvSet(MIGRATED_FLAG_KEY, true);
    console.log('[RRG][db] Migration complete');

    return true;
  } catch (e) {
    console.error('[RRG][db] Migration error:', e);
    return false;
  }
}

// Cleanup expired entries (call periodically or on init)
async function cleanupExpired(ttlUsersMs = 7 * 24 * 60 * 60 * 1000, ttlVerdictsMs = 30 * 24 * 60 * 60 * 1000) {
  try {
    const [usersDeleted, verdictsDeleted] = await Promise.all([
      usersDeleteExpired(ttlUsersMs),
      verdictsDeleteExpired(ttlVerdictsMs)
    ]);
    if (usersDeleted > 0 || verdictsDeleted > 0) {
      console.log('[RRG][db] Cleanup expired:', { usersDeleted, verdictsDeleted });
    }
    return { usersDeleted, verdictsDeleted };
  } catch (e) {
    console.error('[RRG][db] Cleanup error:', e);
    return { usersDeleted: 0, verdictsDeleted: 0 };
  }
}

// Export all data (for backup/debug)
async function exportAllData() {
  try {
    const [users, verdicts, blocklog, keyval] = await Promise.all([
      usersGetAll(),
      verdictsGetAll(),
      blocklogGetAll(500),
      kvGetMultiple(['settings', 'stats', 'tokenBucket', 'allowlist', 'pendingLookups', 'mutedSubs', MIGRATED_FLAG_KEY])
    ]);
    return { users, verdicts, blocklog, ...keyval };
  } catch (e) {
    console.error('[RRG][db] Export error:', e);
    return {};
  }
}

// Import data (for restore)
async function importAllData(data) {
  try {
    const promises = [];

    if (data.users) {
      promises.push(usersPutMultiple(data.users));
    }
    if (data.verdicts) {
      promises.push(verdictsPutMultiple(data.verdicts));
    }
    if (data.blocklog && Array.isArray(data.blocklog)) {
      await blocklogClear();
      for (const entry of data.blocklog.slice(0, 500)) {
        promises.push(blocklogAdd(entry));
      }
    }
    if (data.settings) {
      promises.push(kvSet('settings', data.settings));
    }
    if (data.stats) {
      promises.push(kvSet('stats', data.stats));
    }
    if (data.tokenBucket) {
      promises.push(kvSet('tokenBucket', data.tokenBucket));
    }
    if (data.allowlist) {
      promises.push(kvSet('allowlist', data.allowlist));
    }
    if (data.pendingLookups) {
      promises.push(kvSet('pendingLookups', data.pendingLookups));
    }
    if (data.mutedSubs) {
      promises.push(kvSet('mutedSubs', data.mutedSubs));
    }
    if (data[MIGRATED_FLAG_KEY]) {
      promises.push(kvSet(MIGRATED_FLAG_KEY, data[MIGRATED_FLAG_KEY]));
    }

    await Promise.all(promises);
    console.log('[RRG][db] Import complete');
  } catch (e) {
    console.error('[RRG][db] Import error:', e);
  }
}

// Clear all data (for reset)
async function clearAllData() {
  try {
    await Promise.all([
      usersClear(),
      verdictsClear(),
      blocklogClear(),
      kvRemove('settings'),
      kvRemove('stats'),
      kvRemove('tokenBucket'),
      kvRemove('allowlist'),
      kvRemove('pendingLookups'),
      kvRemove('mutedSubs'),
      kvRemove(MIGRATED_FLAG_KEY)
    ]);
    console.log('[RRG][db] All data cleared');
  } catch (e) {
    console.error('[RRG][db] Clear all error:', e);
  }
}

// Get all keys from keyval store (for debugging)
async function getAllKeyvalKeys() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('keyval', 'readonly');
      const store = tx.objectStore('keyval');
      const request = store.getAllKeys();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } catch (e) {
    console.error('[RRG][db] getAllKeyvalKeys error:', e);
    return [];
  }
}

// Expose for use in service worker (importScripts) and pages (script tag)
// In SW: self.DB = { ... }
// In pages: window.DB = { ... }
const DB = {
  openDB,
  kvGet,
  kvSet,
  kvRemove,
  kvGetMultiple,
  usersGet,
  usersGetMultiple,
  usersPut,
  usersPutMultiple,
  usersDeleteExpired,
  usersGetAll,
  usersClear,
  verdictsGet,
  verdictsGetMultiple,
  verdictsPut,
  verdictsPutMultiple,
  verdictsDeleteExpired,
  verdictsGetAll,
  verdictsClear,
  blocklogGetAll,
  blocklogAdd,
  blocklogClear,
  migrateFromChromeStorage,
  cleanupExpired,
  exportAllData,
  importAllData,
  clearAllData,
  getAllKeyvalKeys
};

// Auto-assign to global scope for both SW and page contexts
if (typeof self !== 'undefined') {
  self.DB = DB;
}
if (typeof window !== 'undefined') {
  window.DB = DB;
}

// Also support CommonJS/ESM if needed
if (typeof module !== 'undefined' && module.exports) {
  module.exports = DB;
}