// Content script for Reddit Repost Guard
// Runs on reddit.com/r/popular* pages

(function() {
  'use strict';

  const LOG_LEVELS = { error: 0, info: 1, debug: 2, trace: 3 };
  let currentLogLevel = 'info';

  function rlog(level, ...args) {
    const lvl = LOG_LEVELS[currentLogLevel] ?? LOG_LEVELS.info;
    if (LOG_LEVELS[level] <= lvl) {
      const prefix = `[RRG][content:${level}]`;
      if (level === 'error') {
        console.error(prefix, ...args);
      } else {
        console.log(prefix, ...args);
      }
    }
  }

  // State
  const processedPosts = new WeakMap();
  const feedRepetition = new Map();
  let observer = null;
  let isEnabled = true;
  let currentMode = 'watch';
  let settings = null;

  const CLASSES = {
    HIGHLIGHT: 'rrg-highlight',
    COLLAPSED: 'rrg-collapsed',
    TOOLTIP: 'rrg-tooltip',
    TOAST: 'rrg-toast',
    UNHIDE_BTN: 'rrg-unhide-btn',
    UNDO_BTN: 'rrg-undo-btn',
    BADGE: 'rrg-badge'
  };

  async function init() {
    try {
      const response = await sendMessage({ type: 'GET_SETTINGS' });
      if (response) {
        settings = response.settings;
        currentMode = settings.mode || 'watch';
        isEnabled = !settings.paused;
        currentLogLevel = settings.logLevel || 'info';
      }

      rlog('info', 'Content script initialized', { mode: currentMode, logLevel: currentLogLevel, url: location.href });

      startObserver();

      // Initial scan of existing DOM
      rlog('trace', 'Running initial DOM scan');
      processVisiblePosts();

      chrome.runtime.onMessage.addListener(handleMessage);

    } catch (e) {
      rlog('error', 'Content init error:', e);
    }
  }

  function sendMessage(message) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          rlog('warn', 'Message error:', chrome.runtime.lastError.message);
          resolve(null);
        } else {
          resolve(response);
        }
      });
    });
  }

  function handleMessage(message, sender, sendResponse) {
    switch (message.type) {
      case 'SETTINGS_UPDATED':
        settings = message.settings;
        currentMode = settings.mode || 'watch';
        isEnabled = !settings.paused;
        currentLogLevel = settings.logLevel || 'info';
        rlog('info', 'Settings updated from background', { mode: currentMode, logLevel: currentLogLevel, paused: settings.paused });
        reprocessVisiblePosts();
        break;
      case 'PAUSE':
        isEnabled = false;
        rlog('info', 'Extension paused');
        break;
      case 'RESUME':
        isEnabled = true;
        rlog('info', 'Extension resumed');
        break;
    }
    sendResponse({ success: true });
    return true;
  }

  function startObserver() {
    if (observer) return;

    rlog('trace', 'Starting MutationObserver', { selector: 'shreddit-post, shreddit-comment' });

    observer = new MutationObserver((mutations) => {
      if (!isEnabled) return;

      let totalAddedNodes = 0;
      let postCandidates = 0;
      let hasNewPosts = false;

      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            totalAddedNodes++;
            if (isPostElement(node) || node.querySelector('shreddit-post, shreddit-comment')) {
              postCandidates++;
              hasNewPosts = true;
            }
          }
        }
        if (hasNewPosts) break;
      }

      if (hasNewPosts) {
        rlog('trace', 'Mutation batch', { totalAddedNodes, postCandidates });
        debounceProcessPosts();
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true
    });

    rlog('debug', 'MutationObserver started on document.body');
  }

  let processDebounceTimer = null;
  function debounceProcessPosts() {
    clearTimeout(processDebounceTimer);
    processDebounceTimer = setTimeout(processVisiblePosts, 100);
  }

  function processVisiblePosts() {
    const posts = document.querySelectorAll('shreddit-post, shreddit-comment');
    const usernames = [];
    const postElements = [];
    let skipped = 0;

    for (const post of posts) {
      if (processedPosts.has(post)) {
        skipped++;
        continue;
      }

      const username = extractAuthor(post);
      if (username) {
        usernames.push(username);
        postElements.push({ post, username });
        feedRepetition.set(username, (feedRepetition.get(username) || 0) + 1);
      } else {
        skipped++;
        rlog('trace', 'extractAuthor returned null', { tagName: post.tagName, className: post.className });
      }
    }

    rlog('debug', 'processVisiblePosts', { total: posts.length, new: usernames.length, skipped, usernames: usernames.slice(0, 10) });

    if (usernames.length > 0) {
      checkUsers(usernames, postElements);
    }
  }

  function reprocessVisiblePosts() {
    rlog('info', 'Reprocessing visible posts due to settings change');
    processedPosts = new WeakMap();
    feedRepetition.clear();
    processVisiblePosts();
  }

  function extractAuthor(element) {
    if (element.tagName === 'SHREDDIT-POST' || element.tagName === 'SHREDDIT-COMMENT') {
      const author = element.getAttribute('author');
      if (author) {
        rlog('trace', 'extractAuthor success (attribute)', { tagName: element.tagName, author });
        return author;
      }
    }

    const authorEl = element.querySelector('.author, [data-author], ._2tbHP6ZydRpjI44J3syuqC');
    if (authorEl) {
      const author = authorEl.getAttribute('data-author') ||
                     authorEl.getAttribute('author') ||
                     authorEl.textContent?.trim();
      if (author) {
        rlog('trace', 'extractAuthor success (fallback)', { tagName: element.tagName, method: 'querySelector', author });
        return author;
      }
    }

    const dataAuthor = element.getAttribute('data-author');
    if (dataAuthor) {
      rlog('trace', 'extractAuthor success (data-author)', { tagName: element.tagName, author: dataAuthor });
      return dataAuthor;
    }

    rlog('trace', 'extractAuthor failed', { tagName: element.tagName, className: element.className });
    return null;
  }

  async function checkUsers(usernames, postElements) {
    const feedRepMap = {};
    for (const name of usernames) {
      feedRepMap[name] = feedRepetition.get(name) || 0;
    }

    rlog('info', 'Sending CHECK_USERS to background', { usernames, feedRepetition: feedRepMap });

    const response = await sendMessage({
      type: 'CHECK_USERS',
      usernames,
      feedRepetition: feedRepMap
    });

    if (!response || !response.results) {
      rlog('warn', 'CHECK_USERS returned no results');
      return;
    }

    for (const { post, username } of postElements) {
      const result = response.results[username];
      if (result) {
        rlog('trace', 'Applying verdict', { username, verdict: result.verdict, score: result.score, signals: result.signals });
        applyVerdict(post, username, result);
      }
    }
  }

  function applyVerdict(post, username, verdict) {
    processedPosts.set(post, { username, verdict: verdict.verdict });
    removeExistingStyles(post);

    switch (verdict.verdict) {
      case 'watch':
        highlightPost(post, username, verdict);
        break;
      case 'soft':
        collapsePost(post, username, verdict);
        break;
      case 'hard':
        collapsePost(post, username, verdict);
        break;
      case 'allow':
      default:
        break;
    }
  }

  function removeExistingStyles(post) {
    post.classList.remove(CLASSES.HIGHLIGHT, CLASSES.COLLAPSED);
    const existingTooltip = post.querySelector(`.${CLASSES.TOOLTIP}`);
    if (existingTooltip) existingTooltip.remove();
    const existingPlaceholder = post.querySelector(`.${CLASSES.COLLAPSED}-placeholder`);
    if (existingPlaceholder) existingPlaceholder.remove();
  }

  function highlightPost(post, username, verdict) {
    post.classList.add(CLASSES.HIGHLIGHT);

    const tooltip = document.createElement('div');
    tooltip.className = CLASSES.TOOLTIP;
    tooltip.innerHTML = buildTooltipContent(username, verdict);
    post.appendChild(tooltip);

    let tooltipTimeout;
    post.addEventListener('mouseenter', () => {
      tooltipTimeout = setTimeout(() => {
        tooltip.style.opacity = '1';
        tooltip.style.visibility = 'visible';
      }, 300);
    });

    post.addEventListener('mouseleave', () => {
      clearTimeout(tooltipTimeout);
      tooltip.style.opacity = '0';
      tooltip.style.visibility = 'hidden';
    });
  }

  function collapsePost(post, username, verdict) {
    post.classList.add(CLASSES.COLLAPSED);

    const placeholder = document.createElement('div');
    placeholder.className = `${CLASSES.COLLAPSED}-placeholder`;
    placeholder.innerHTML = `
      <div class="rrg-placeholder-content">
        <span class="rrg-placeholder-text">Hidden: suspected repost bot (${username})</span>
        <div class="rrg-placeholder-actions">
          <button class="${CLASSES.UNHIDE_BTN}" data-username="${username}">Unhide</button>
          ${verdict.verdict === 'soft' ? `<button class="${CLASSES.UNDO_BTN}" data-username="${username}">Undo</button>` : ''}
        </div>
        <div class="rrg-placeholder-reason">${buildReasonText(verdict)}</div>
      </div>
    `;

    post.parentNode.insertBefore(placeholder, post);
    post.style.display = 'none';

    placeholder.querySelector(`.${CLASSES.UNHIDE_BTN}`).addEventListener('click', (e) => {
      e.stopPropagation();
      unhidePost(post, placeholder, username);
    });

    const undoBtn = placeholder.querySelector(`.${CLASSES.UNDO_BTN}`);
    if (undoBtn) {
      undoBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        undoAction(username);
      });
    }
  }

  function unhidePost(post, placeholder, username) {
    post.style.display = '';
    post.classList.remove(CLASSES.COLLAPSED);
    placeholder.remove();
    processedPosts.delete(post);

    sendMessage({ type: 'RESTORE_USER', username });
    showToast(`Restored ${username}`);
  }

  async function undoAction(username) {
    await sendMessage({ type: 'ADD_ALLOWLIST', username });
    showToast(`Added ${username} to allowlist`);

    for (const [post, data] of processedPosts) {
      if (data.username === username) {
        const placeholder = post.previousElementSibling;
        if (placeholder && placeholder.classList.contains(`${CLASSES.COLLAPSED}-placeholder`)) {
          unhidePost(post, placeholder, username);
        }
      }
    }
  }

  function buildTooltipContent(username, verdict) {
    const signals = verdict.signals || [];
    const signalLabels = {
      high_karma: 'High total karma (≥700k)',
      high_velocity: 'High karma velocity (≥300/day)',
      link_heavy: 'Link-heavy poster',
      feed_repetition: 'Repeated in feed (≥3 times)',
      generated_username: 'Generated username pattern',
      allowlisted: 'Allowlisted',
      no_data: 'No user data available',
      suspended: 'Suspended account',
      age_lt_7d: 'Account < 7 days old'
    };

    const items = signals.map(s => `<li>${signalLabels[s] || s}</li>`).join('');
    return `
      <div class="rrg-tooltip-header">Repost Guard: ${username}</div>
      <div class="rrg-tooltip-score">Score: ${verdict.score} / ${settings?.thresholds?.blockThreshold || 3}</div>
      <ul class="rrg-tooltip-signals">${items}</ul>
      <div class="rrg-tooltip-mode">Mode: ${currentMode}</div>
    `;
  }

  function buildReasonText(verdict) {
    const signals = verdict.signals || [];
    const signalLabels = {
      high_karma: 'High karma',
      high_velocity: 'High velocity',
      link_heavy: 'Link-heavy',
      feed_repetition: 'Feed repetition',
      generated_username: 'Suspicious username'
    };
    return signals.map(s => signalLabels[s] || s).join(', ');
  }

  function showToast(message) {
    const existing = document.querySelector(`.${CLASSES.TOAST}`);
    if (existing) existing.remove();

    const toast = document.createElement('div');
    toast.className = CLASSES.TOAST;
    toast.textContent = message;
    document.body.appendChild(toast);

    requestAnimationFrame(() => {
      toast.classList.add('show');
    });

    setTimeout(() => {
      toast.classList.remove('show');
      setTimeout(() => toast.remove(), 300);
    }, 4000);
  }

  function isPostElement(element) {
    return element.tagName === 'SHREDDIT-POST' || element.tagName === 'SHREDDIT-COMMENT';
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.addEventListener('beforeunload', () => {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  });
})();