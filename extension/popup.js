// Popup script for Reddit Repost Guard

const MODE_DESCRIPTIONS = {
  watch: 'Highlight suspected repost bots with yellow border. Hover for details.',
  soft: 'Auto-collapse suspected bots. Click "Unhide" or "Undo" to restore.',
  hard: 'Same as Soft, plus permanently blocks users via Reddit API (requires opt-in).'
};

const HARD_BLOCK_DESC = {
  true: 'Hard blocking is ENABLED. Users will be blocked via Reddit API.',
  false: 'Hard blocking is DISABLED. Enable to allow API blocking in Hard mode.'
};

// Initialize popup
document.addEventListener('DOMContentLoaded', async () => {
  const loadingOverlay = document.getElementById('loadingOverlay');
  try {
    await loadData();
  } finally {
    if (loadingOverlay) {
      loadingOverlay.classList.add('hidden');
    }
  }
  setupEventListeners();
  startAutoRefresh();
});

// Load data from background
async function loadData() {
  try {
    const response = await sendMessage({ type: 'GET_SETTINGS' });
    if (response) {
      renderSettings(response.settings);
      renderStats(response.stats);
    }

    const logResponse = await sendMessage({ type: 'GET_BLOCKLOG' });
    if (logResponse) {
      renderLog(logResponse.log.slice(0, 20));
    }
  } catch (e) {
    console.error('[Reddit Repost Guard] Popup load error:', e);
  }
}

// Send message to background
function sendMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        console.warn('[Reddit Repost Guard] Popup message error:', chrome.runtime.lastError.message);
        resolve(null);
      } else {
        resolve(response);
      }
    });
  });
}

// Render settings
function renderSettings(settings) {
  // Mode buttons
  document.querySelectorAll('.mode-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.mode === settings.mode);
    btn.disabled = settings.paused;
  });

  // Mode description
  const descEl = document.getElementById('modeDesc');
  descEl.textContent = MODE_DESCRIPTIONS[settings.mode] || '';

  // Hard block toggle
  const hardToggle = document.getElementById('hardBlockToggle');
  hardToggle.checked = settings.hardBlockEnabled;
  hardToggle.disabled = settings.mode !== 'hard' || settings.paused;

  const hardDesc = document.getElementById('hardBlockDesc');
  hardDesc.textContent = HARD_BLOCK_DESC[settings.hardBlockEnabled];

  // Status badge
  const statusBadge = document.getElementById('statusBadge');
  if (settings.paused) {
    statusBadge.textContent = 'PAUSED';
    statusBadge.className = 'status-badge paused';
  } else {
    statusBadge.textContent = 'ACTIVE';
    statusBadge.className = 'status-badge active';
  }
}

// Render stats
function renderStats(stats) {
  document.getElementById('statChecked').textContent = stats.checkedToday || 0;
  document.getElementById('statHidden').textContent = stats.hiddenToday || 0;
}

// Map legacy soft/hard verdicts to hidden for display
function mapVerdictForDisplay(v) {
  return (v === 'soft' || v === 'hard') ? 'hidden' : v;
}

// Render log
function renderLog(log) {
  const container = document.getElementById('logList');

  if (!log || log.length === 0) {
    container.innerHTML = '<div class="log-empty">No actions yet</div>';
    return;
  }

  container.innerHTML = log.map(entry => {
    const time = new Date(entry.timestamp).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit'
    });
    const date = new Date(entry.timestamp).toLocaleDateString([], {
      month: 'short',
      day: 'numeric'
    });
    const displayVerdict = mapVerdictForDisplay(entry.verdict);

    return `
      <div class="log-item ${displayVerdict}">
        <span class="log-user">${escapeHtml(entry.user)}</span>
        <div class="log-meta">
          <span class="log-verdict ${displayVerdict}">${displayVerdict}</span>
          <span class="log-time">${date} ${time}</span>
        </div>
      </div>
    `;
  }).join('');
}

// Setup event listeners
function setupEventListeners() {
  // Mode buttons
  document.querySelectorAll('.mode-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;

      const mode = btn.dataset.mode;
      await sendMessage({
        type: 'UPDATE_SETTINGS',
        settings: { mode }
      });
      await loadData();
    });
  });

  // Hard block toggle
  document.getElementById('hardBlockToggle').addEventListener('change', async (e) => {
    await sendMessage({
      type: 'UPDATE_SETTINGS',
      settings: { hardBlockEnabled: e.target.checked }
    });
    await loadData();
  });

  // Options link
  document.getElementById('openOptions').addEventListener('click', (e) => {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
    window.close();
  });

  // View full log link
  document.getElementById('viewLog').addEventListener('click', (e) => {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
    window.close();
  });
}

// Auto-refresh data every 5 seconds
let refreshInterval = null;
function startAutoRefresh() {
  refreshInterval = setInterval(loadData, 5000);
}

// Cleanup on close
window.addEventListener('beforeunload', () => {
  if (refreshInterval) clearInterval(refreshInterval);
});

// Utility: escape HTML
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}