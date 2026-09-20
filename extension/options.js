// Options page script for Reddit Repost Guard

const THRESHOLD_DEFINITIONS = [
  {
    key: 'minKarma',
    label: 'Min Total Karma',
    desc: 'Signal 1: Total karma (link + comment) ≥ this value',
    min: 100000,
    max: 2000000,
    step: 50000,
    default: 700000,
    format: v => v >= 1000000 ? (v / 1000000).toFixed(1) + 'M' : (v / 1000).toFixed(0) + 'k'
  },
  {
    key: 'velocityPerDay',
    label: 'Min Velocity (karma/day)',
    desc: 'Signal 2: Total karma / max(account age, 90 days) ≥ this value',
    min: 50,
    max: 2000,
    step: 25,
    default: 300,
    format: v => v + '/day'
  },
  {
    key: 'linkHeavyRatio',
    label: 'Link/Comment Ratio',
    desc: 'Signal 3: Link karma ≥ this × comment karma',
    min: 1,
    max: 10,
    step: 0.5,
    default: 3,
    format: v => v + '×'
  },
  {
    key: 'linkHeavyMin',
    label: 'Min Link Karma (Link-Heavy)',
    desc: 'Signal 3: Also requires link karma ≥ this value',
    min: 50000,
    max: 500000,
    step: 10000,
    default: 150000,
    format: v => (v / 1000).toFixed(0) + 'k'
  },
  {
    key: 'feedRepetition',
    label: 'Feed Repetition Count',
    desc: 'Signal 4: Same author appears ≥ this many times in current session',
    min: 2,
    max: 10,
    step: 1,
    default: 3,
    format: v => v + '×'
  },
  {
    key: 'usernamePatternWeight',
    label: 'Username Pattern Weight',
    desc: 'Signal 5: Tiebreaker for generated usernames (letters + 2+ digits/underscores)',
    min: 0,
    max: 1,
    step: 0.1,
    default: 0.5,
    format: v => '+' + v
  },
  {
    key: 'blockThreshold',
    label: 'Block Threshold (Score)',
    desc: 'Total score ≥ this value triggers action',
    min: 1,
    max: 5,
    step: 0.5,
    default: 3,
    format: v => '≥ ' + v
  }
];

const TOGGLE_DEFINITIONS = [
  {
    key: 'hardBlockEnabled',
    label: 'Enable Hard Blocking',
    desc: 'When in Hard mode, actually call Reddit API to block users. Requires explicit opt-in.',
    dependsOnMode: 'hard'
  }
];

const LOG_LEVEL_OPTIONS = [
  { value: 'error', label: 'Error only' },
  { value: 'info', label: 'Info (default)' },
  { value: 'debug', label: 'Debug' },
  { value: 'trace', label: 'Trace (verbose)' }
];

// State
let settings = { ...getDefaultSettings() };
let allowlist = new Set();
let mutedSubs = []; // [{id, name, ts}]
let log = [];
let logFilterText = '';
let logFilterVerdict = 'all';
const LOG_RENDER_CAP = 200;

document.addEventListener('DOMContentLoaded', async () => {
  await loadAllData();
  renderAll();
  setupEventListeners();
});

async function loadAllData() {
  try {
    const [settingsRes, allowlistRes, logRes, mutedSubsRes] = await Promise.all([
      sendMessage({ type: 'GET_SETTINGS' }),
      sendMessage({ type: 'GET_ALLOWLIST' }),
      sendMessage({ type: 'GET_BLOCKLOG' }),
      sendMessage({ type: 'GET_MUTED_SUBS' })
    ]);

    if (settingsRes) {
      settings = { ...getDefaultSettings(), ...settingsRes.settings };
    }
    if (allowlistRes) {
      allowlist = new Set(allowlistRes.allowlist || []);
    }
    if (logRes) {
      log = logRes.log || [];
    }
    if (mutedSubsRes) {
      mutedSubs = mutedSubsRes.mutedSubs || [];
    }
  } catch (e) {
    console.error('[Reddit Repost Guard] Options load error:', e);
  }
}

function sendMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        console.warn('[Reddit Repost Guard] Options message error:', chrome.runtime.lastError.message);
        resolve(null);
      } else {
        resolve(response);
      }
    });
  });
}

function getDefaultSettings() {
  return {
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
    hiddenPostDisplay: 'placeholder',
    customCss: '',
    subFilterPatterns: ''
  };
}

function renderAll() {
  renderThresholds();
  renderToggles();
  renderDisplaySettings();
  renderCustomCss();
  renderSubFilterPatterns();
  renderLogLevel();
  renderAllowlist();
  renderMutedSubs();
  renderLog();
}

function renderThresholds() {
  const container = document.getElementById('thresholdsContainer');
  container.innerHTML = THRESHOLD_DEFINITIONS.map(def => {
    const value = settings.thresholds[def.key] ?? def.default;
    return `
      <div class="threshold-item">
        <div class="threshold-label">
          <span class="threshold-name">${def.label}</span>
          <span class="threshold-value" id="thresholdVal-${def.key}">${def.format(value)}</span>
        </div>
        <div class="threshold-desc">${def.desc}</div>
        <input type="range"
          id="threshold-${def.key}"
          min="${def.min}"
          max="${def.max}"
          step="${def.step}"
          value="${value}"
          data-key="${def.key}"
        >
      </div>
    `;
  }).join('');

  THRESHOLD_DEFINITIONS.forEach(def => {
    const slider = document.getElementById(`threshold-${def.key}`);
    const valueEl = document.getElementById(`thresholdVal-${def.key}`);
    slider.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      settings.thresholds[def.key] = val;
      valueEl.textContent = def.format(val);
    });
    slider.addEventListener('change', debounce(saveThresholds, 300));
  });
}

function renderToggles() {
  const container = document.getElementById('togglesContainer');
  container.innerHTML = TOGGLE_DEFINITIONS.map(def => {
    const isEnabled = settings[def.key] === true;
    const isDisabled = def.dependsOnMode && settings.mode !== def.dependsOnMode;
    return `
      <div class="toggle-row">
        <div class="toggle-info">
          <div class="toggle-name">${def.label}${isDisabled ? ' <span style="color:#888;font-weight:normal;font-size:12px">(requires Hard mode)</span>' : ''}</div>
          <div class="toggle-desc">${def.desc}</div>
        </div>
        <label class="toggle-switch">
          <input type="checkbox" id="toggle-${def.key}" ${isEnabled ? 'checked' : ''} ${isDisabled ? 'disabled' : ''}>
          <span class="toggle-slider"></span>
        </label>
      </div>
    `;
  }).join('');

  TOGGLE_DEFINITIONS.forEach(def => {
    const checkbox = document.getElementById(`toggle-${def.key}`);
    checkbox.addEventListener('change', async (e) => {
      if (e.target.disabled) return;
      settings[def.key] = e.target.checked;
      await saveSettings();
    });
  });
}

function renderDisplaySettings() {
  const displaySelect = document.getElementById('hiddenPostDisplaySelect');

  if (displaySelect) {
    displaySelect.value = settings.hiddenPostDisplay || 'placeholder';
    displaySelect.addEventListener('change', async (e) => {
      settings.hiddenPostDisplay = e.target.value;
      await saveSettings();
    });
  }
}

function renderCustomCss() {
  const textarea = document.getElementById('customCssTextarea');
  if (!textarea) return;

  textarea.value = settings.customCss || '';

  let saveTimer = null;
  textarea.addEventListener('input', () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      settings.customCss = textarea.value;
      await saveSettings();
    }, 400);
  });
}

function renderSubFilterPatterns() {
  const textarea = document.getElementById('subFilterPatternsTextarea');
  if (!textarea) return;

  textarea.value = settings.subFilterPatterns || '';

  let saveTimer = null;
  textarea.addEventListener('input', () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      settings.subFilterPatterns = textarea.value;
      await saveSettings();
    }, 400);
  });
}

function renderLogLevel() {
  const select = document.getElementById('logLevelSelect');
  if (select) {
    select.value = settings.logLevel || 'info';
    select.addEventListener('change', async (e) => {
      settings.logLevel = e.target.value;
      await saveSettings();
    });
  }
}

function renderAllowlist() {
  const container = document.getElementById('allowlistContainer');
  const sorted = Array.from(allowlist).sort();

  if (sorted.length === 0) {
    container.innerHTML = '<div class="empty-state"><div class="empty-state-icon">👥</div><p>No allowlisted users</p></div>';
    return;
  }

  container.innerHTML = sorted.map(username => `
    <div class="allowlist-item">
      <span class="allowlist-username">u/${escapeHtml(username)}</span>
      <button class="btn btn-danger btn-sm" data-username="${escapeHtml(username)}" title="Remove from allowlist">Remove</button>
    </div>
  `).join('');

  container.querySelectorAll('button[data-username]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const username = btn.dataset.username;
      allowlist.delete(username);
      await saveAllowlist();
      renderAllowlist();
    });
  });
}

function renderMutedSubs() {
  const container = document.getElementById('mutedSubsContainer');
  const sorted = [...mutedSubs].sort((a, b) => a.name.localeCompare(b.name));

  if (sorted.length === 0) {
    container.innerHTML = '<div class="empty-state"><div class="empty-state-icon">🔇</div><p>No muted subreddits</p></div>';
    return;
  }

  container.innerHTML = sorted.map(sub => `
    <div class="allowlist-item">
      <span class="allowlist-username">${escapeHtml(sub.name)}</span>
      <button class="btn btn-secondary btn-sm" data-sub-id="${escapeHtml(sub.id)}" title="Unmute subreddit">Unmute</button>
    </div>
  `).join('');

  container.querySelectorAll('button[data-sub-id]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const subredditId = btn.dataset.subId;
      const sub = mutedSubs.find(s => s.id === subredditId);
      if (!sub) return;
      await sendMessage({ type: 'UNMUTE_SUB', subredditId: sub.id, subredditName: sub.name });
      await loadAllData();
      renderMutedSubs();
    });
  });
}

function renderLog() {
  const tbody = document.getElementById('logTableBody');
  const emptyState = document.getElementById('logEmpty');
  const table = document.getElementById('logTable');
  const countEl = document.getElementById('logFilterCount');
  const verdictSelect = document.getElementById('logFilterVerdict');

  if (!log || log.length === 0) {
    tbody.innerHTML = '';
    emptyState.style.display = 'block';
    table.style.display = 'none';
    if (countEl) countEl.textContent = '';
    return;
  }

  // Ensure filter options: replace legacy soft/hard with 'hidden'
  // Keep watch, allow, restored, hidden
  const standardOptions = ['all', 'watch', 'hidden', 'allow', 'restored'];
  for (const val of standardOptions) {
    if (!verdictSelect.querySelector(`option[value="${val}"]`)) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = val.charAt(0).toUpperCase() + val.slice(1);
      if (val === 'all') opt.textContent = 'All verdicts';
      verdictSelect.appendChild(opt);
    }
  }
  // Remove legacy soft/hard options if present
  for (const val of ['soft', 'hard']) {
    const legacyOpt = verdictSelect.querySelector(`option[value="${val}"]`);
    if (legacyOpt) legacyOpt.remove();
  }

  // Dynamically add "allow" option only if any logged entries have it
  const hasAllow = log.some(e => e.verdict === 'allow');
  const allowOpt = verdictSelect.querySelector('option[data-allow]');
  if (hasAllow && !allowOpt) {
    const opt = document.createElement('option');
    opt.value = 'allow';
    opt.textContent = 'Allow';
    opt.dataset.allow = '1';
    verdictSelect.appendChild(opt);
  } else if (!hasAllow && allowOpt) {
    allowOpt.remove();
  }

  // Filter - map legacy soft/hard to hidden for matching
  const mapVerdictForFilter = (v) => (v === 'soft' || v === 'hard') ? 'hidden' : v;
  const filtered = log.filter(entry => {
    if (logFilterText && !entry.user.toLowerCase().includes(logFilterText.toLowerCase())) return false;
    if (logFilterVerdict !== 'all' && mapVerdictForFilter(entry.verdict) !== logFilterVerdict) return false;
    return true;
  });

  const total = filtered.length;
  const capped = total > LOG_RENDER_CAP;
  const visible = capped ? filtered.slice(0, LOG_RENDER_CAP) : filtered;

  emptyState.style.display = 'none';
  table.style.display = 'table';

  if (countEl) {
    countEl.textContent = capped
      ? 'Showing ' + LOG_RENDER_CAP + ' of ' + total
      : (total === log.length ? '' : 'Showing ' + total + ' of ' + log.length);
  }

  const mapVerdictForDisplay = (v) => (v === 'soft' || v === 'hard') ? 'hidden' : v;

  tbody.innerHTML = visible.map(entry => {
    const time = new Date(entry.timestamp).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
    const signals = (entry.signals || []).join(', ');
    const displayVerdict = mapVerdictForDisplay(entry.verdict);

    return `
      <tr>
        <td class="log-user-cell">u/${escapeHtml(entry.user)}</td>
        <td><span class="log-verdict-badge ${displayVerdict}">${displayVerdict}</span></td>
        <td class="log-signals" title="${escapeHtml(signals)}">${escapeHtml(signals)}</td>
        <td>${escapeHtml(entry.mode)}</td>
        <td class="log-time">${time}</td>
        <td class="log-actions">
          ${displayVerdict !== 'restored' && displayVerdict !== 'allow' ?
            `<button class="btn btn-secondary btn-sm" data-restore="${escapeHtml(entry.user)}" title="Show this post and stop hiding this user's future posts. This action is logged.">Restore</button>` : ''}
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('button[data-restore]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const username = btn.dataset.restore;
      await sendMessage({ type: 'RESTORE_USER', username });
      await loadAllData();
      renderLog();
    });
  });
}

async function saveThresholds() {
  await sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: { thresholds: settings.thresholds }
  });
}

async function saveSettings() {
  await sendMessage({
    type: 'UPDATE_SETTINGS',
    settings
  });
  renderToggles();
  renderDisplaySettings();
  renderLogLevel();
}

async function saveAllowlist() {
  await sendMessage({
    type: 'ADD_ALLOWLIST',
    username: ''
  });
  await DB.kvSet('allowlist', Array.from(allowlist));
}

async function saveMutedSubs() {
  await DB.kvSet('mutedSubs', mutedSubs);
}

function setupEventListeners() {
  document.getElementById('addAllowlistBtn').addEventListener('click', async () => {
    const input = document.getElementById('allowlistInput');
    const username = input.value.trim().replace(/^u\//, '').toLowerCase();
    if (!username) return;

    allowlist.add(username);
    await saveAllowlist();
    input.value = '';
    renderAllowlist();
  });

  document.getElementById('allowlistInput').addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
      document.getElementById('addAllowlistBtn').click();
    }
  });

  document.getElementById('refreshLogBtn').addEventListener('click', async () => {
    await loadAllData();
    renderLog();
  });

  document.getElementById('clearLogBtn').addEventListener('click', async () => {
    if (!confirm('Clear entire action log? This cannot be undone.')) return;
    await DB.blocklogClear();
    await loadAllData();
    renderLog();
  });

  // Log filter listeners
  document.getElementById('logFilterText').addEventListener('input', (e) => {
    logFilterText = e.target.value.trim();
    renderLog();
  });

  document.getElementById('logFilterVerdict').addEventListener('change', (e) => {
    logFilterVerdict = e.target.value;
    renderLog();
  });

  document.getElementById('exportBtn').addEventListener('click', async () => {
    const data = await exportData();
    document.getElementById('exportTextarea').value = JSON.stringify(data, null, 2);
  });

  document.getElementById('copyExportBtn').addEventListener('click', () => {
    const textarea = document.getElementById('exportTextarea');
    textarea.select();
    document.execCommand('copy');
    const btn = document.getElementById('copyExportBtn');
    const original = btn.textContent;
    btn.textContent = 'Copied!';
    setTimeout(() => btn.textContent = original, 1500);
  });

  document.getElementById('importBtn').addEventListener('click', async () => {
    const textarea = document.getElementById('importTextarea');
    try {
      const data = JSON.parse(textarea.value);
      await DB.importAllData(data);
      await loadAllData();
      renderAll();
      alert('Import successful!');
      textarea.value = '';
    } catch (e) {
      alert('Invalid JSON: ' + e.message);
    }
  });

  document.getElementById('clearCachesBtn').addEventListener('click', async () => {
    if (!confirm('Clear all user/verdict caches? This will force re-checking all users.')) return;
    await sendMessage({ type: 'CLEAR_CACHES' });
    alert('Caches cleared.');
  });

  document.getElementById('resetAllBtn').addEventListener('click', async () => {
    if (!confirm('RESET EVERYTHING? This deletes all settings, allowlist, logs, and caches. Cannot be undone.')) return;
    if (!confirm('Are you absolutely sure?')) return;
    await DB.clearAllData();
    await loadAllData();
    renderAll();
    alert('All data reset to defaults.');
  });
}

async function exportData() {
  const data = await DB.exportAllData();
  return data;
}

function debounce(fn, ms) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}