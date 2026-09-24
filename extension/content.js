// Content script for Reddit Repost Guard
// Runs on all reddit.com pages (author links everywhere, scoring only on r/popular)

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

  // Check if we're on r/popular (where scoring applies)
  function isPopular() {
    return location.pathname === '/r/popular' || location.pathname.startsWith('/r/popular/');
  }

  // Empty errors array (errors: []) means success — [] is truthy in JS so !data.errors is wrong
  function hasGraphQLErrors(data) {
    if (Array.isArray(data?.errors)) return data.errors.length > 0;
    return !!data?.errors;
  }

  // GraphQL always returns HTTP 200 — the reason lives in errors[] / nested payload, never in bare status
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
    } catch (e) { /* ignore */ }
    return null;
  }

  // State
  let processedPosts = new WeakMap(); // reassigned (not mutated) by reprocessVisiblePosts — WeakMap has no clear()
  const feedRepetition = new Map();
  let observer = null;
  let isEnabled = true;
  let currentMode = 'watch';
  let settings = null;
  let hiddenPostDisplay = 'placeholder';
  let linkOnlyModeLogged = false;
  const mutedSubsCache = new Map(); // subredditId -> {id, name, ts}
  let subFilterPatterns = []; // compiled RegExp[] from settings.subFilterPatterns

  const CLASSES = {
    HIGHLIGHT: 'rrg-highlight',
    COLLAPSED: 'rrg-collapsed',
    TOOLTIP: 'rrg-tooltip',
    TOAST: 'rrg-toast',
    UNHIDE_BTN: 'rrg-unhide-btn',
    UNDO_BTN: 'rrg-undo-btn',
    BADGE: 'rrg-badge',
    AUTHOR_LINK: 'rrg-author-link'
  };

  async function init() {
    try {
      const response = await sendMessage({ type: 'GET_SETTINGS' });
      if (response) {
        settings = response.settings;
        currentMode = settings.mode || 'watch';
        isEnabled = !settings.paused;
        currentLogLevel = settings.logLevel || 'info';
        hiddenPostDisplay = settings.hiddenPostDisplay || 'placeholder';
        subFilterPatterns = compileSubFilterPatterns(settings.subFilterPatterns || '');
      }

      rlog('info', 'Content script initialized', { mode: currentMode, logLevel: currentLogLevel, hiddenPostDisplay, subFilterPatterns: subFilterPatterns.length, url: location.href, isPopular: isPopular() });

      startObserver();
      await loadMutedSubs();
      applyCustomCss(settings.customCss || '');

      // Initial scan of existing DOM
      rlog('trace', 'Running initial DOM scan');
      processVisiblePosts();

      chrome.runtime.onMessage.addListener(handleMessage);

    } catch (e) {
      rlog('error', 'Content init error:', e);
    }
  }

  function applyCustomCss(css) {
    try {
      const STYLE_ID = 'rrg-custom-css';
      let el = document.getElementById(STYLE_ID);

      if (!css || !css.trim()) {
        if (el) el.remove();
        return;
      }

      if (!el) {
        el = document.createElement('style');
        el.id = STYLE_ID;
        // Append to head so user CSS loads after our built-in styles.css
        (document.head || document.documentElement).appendChild(el);
      }

      el.textContent = css;
    } catch (e) {
      rlog('error', 'applyCustomCss error:', e);
    }
  }

  // Compile subreddit filter patterns from newline-separated string
  function compileSubFilterPatterns(patternString) {
    const patterns = [];
    if (!patternString || !patternString.trim()) {
      return patterns;
    }
    const lines = patternString.split('\n');
    let validCount = 0;
    let invalidCount = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        // Match against bare subreddit name (no r/ prefix), case-insensitive
        const regex = new RegExp(trimmed, 'i');
        patterns.push({ regex, pattern: trimmed });
        validCount++;
      } catch (e) {
        invalidCount++;
        rlog('trace', 'Invalid subreddit filter pattern skipped', { pattern: trimmed, error: e.message });
      }
    }
    if (invalidCount > 0) {
      rlog('info', 'Subreddit filter patterns compiled', { valid: validCount, invalid: invalidCount });
    } else if (validCount > 0) {
      rlog('trace', 'Subreddit filter patterns compiled', { valid: validCount });
    }
    return patterns;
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
        hiddenPostDisplay = settings.hiddenPostDisplay || 'placeholder';
        subFilterPatterns = compileSubFilterPatterns(settings.subFilterPatterns || '');
        rlog('info', 'Settings updated from background', { mode: currentMode, logLevel: currentLogLevel, paused: settings.paused, hiddenPostDisplay, subFilterPatterns: subFilterPatterns.length });
        applyCustomCss(settings.customCss || '');
        loadMutedSubs().then(() => reprocessVisiblePosts());
        break;
      case 'PAUSE':
        isEnabled = false;
        rlog('info', 'Extension paused');
        break;
      case 'RESUME':
        isEnabled = true;
        rlog('info', 'Extension resumed');
        break;
      case 'PERFORM_BLOCK':
        // Fallback: execute GraphQL block from content script (same-origin)
        (async () => {
          try {
            const { username, redditorId, csrfToken } = message;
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
            rlog('info', 'Content script performing GraphQL block', { username, redditorId, hasCsrf: !!csrfToken });
            const response = await fetch(url, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json'
              },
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
              rlog('warn', 'GraphQL rate limited (200) in content script', { username, redditorId, errors: data.errors });
              sendResponse({ success: false, status: response.status, rateLimited: true });
            } else {
              rlog('info', 'Content script GraphQL block result', { username, redditorId, status: response.ok ? 'ok' : 'failed', hasErrors: hasGraphQLErrors(data) });
              sendResponse({ success, status: response.status, error: success ? undefined : (getGraphQLErrorMessage(data) || (response.status !== 200 ? `HTTP ${response.status}` : 'unknown GraphQL error')) });
            }
          } catch (e) {
            rlog('error', 'Content script GraphQL block error', { username: message.username, error: e.message });
            sendResponse({ success: false, error: e.message });
          }
        })();
        return true; // async response
      case 'PERFORM_MUTE_SUB':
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
              headers: {
                'Content-Type': 'application/json'
              },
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
            rlog('error', 'Content script GraphQL mute error', { subredditId: message.subredditId, error: e.message });
            sendResponse({ success: false, error: e.message });
          }
        })();
        return true; // async response
      case 'PERFORM_UNMUTE_SUB':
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
              headers: {
                'Content-Type': 'application/json'
              },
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
            rlog('error', 'Content script GraphQL unmute error', { subredditId: message.subredditId, error: e.message });
            sendResponse({ success: false, error: e.message });
          }
        })();
        return true; // async response
      case 'MANUAL_BLOCK':
        // Response from background after manual block
        (async () => {
          try {
            const { username, success, status, redditorId, rateLimited, retrySec } = message;
            rlog('info', 'Manual block response', { username, success, status, rateLimited, retrySec });
            if (success) {
              // Find and collapse the post
              for (const [post, data] of processedPosts) {
                if (data.username === username) {
                  // Apply manual block verdict locally
                  applyVerdict(post, username, { verdict: 'manual', signals: ['manual'], score: 99 });
                  showToast(`Blocked u/${username}`);
                  break;
                }
              }
            } else if (rateLimited) {
              const wait = retrySec ? `${retrySec}s` : 'a moment';
              showToast(`Rate limited. Try again in ${wait}.`);
            } else {
              showToast(`Failed to block u/${username} (${status})`);
            }
          } catch (e) {
            rlog('error', 'MANUAL_BLOCK response error', { error: e.message });
          }
        })();
        sendResponse({ success: true });
        return true;
      case 'MUTE_SUB':
        // Response from background after mute subreddit
        (async () => {
          try {
            const { subredditId, subredditName, success, status, rateLimited, retrySec } = message;
            rlog('info', 'Mute subreddit response', { subredditId, subredditName, success, status, rateLimited, retrySec });
            if (success) {
              // Hide all posts from this subreddit
              hideSubredditPosts(subredditId, subredditName);
              showToast(`Muted ${subredditName}`);
            } else if (rateLimited) {
              const wait = retrySec ? `${retrySec}s` : 'a moment';
              showToast(`Rate limited. Try again in ${wait}.`);
            } else {
              showToast(`Failed to mute ${subredditName} (${status})`);
            }
          } catch (e) {
            rlog('error', 'MUTE_SUB response error', { error: e.message });
          }
        })();
        sendResponse({ success: true });
        return true;
      case 'UNMUTE_SUB':
        // Unmute subreddit (from options or undo)
        (async () => {
          try {
            const { subredditId, subredditName } = message;
            rlog('info', 'Unmute subreddit', { subredditId, subredditName });
            unmuteSubreddit(subredditId, subredditName);
            showToast(`Unmuted ${subredditName}`);
          } catch (e) {
            rlog('error', 'UNMUTE_SUB error', { error: e.message });
          }
        })();
        sendResponse({ success: true });
        return true;
    }
    sendResponse({ success: true });
    return true;
  }

  function startObserver() {
    if (observer) return;

    rlog('trace', 'Starting MutationObserver', { selector: 'shreddit-post, shreddit-comment, shreddit-post-detail' });

    observer = new MutationObserver((mutations) => {
      if (!isEnabled) return;

      let totalAddedNodes = 0;
      let postCandidates = 0;
      let hasNewPosts = false;

      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            totalAddedNodes++;
            if (isPostElement(node) || node.querySelector('shreddit-post, shreddit-comment, shreddit-post-detail')) {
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

  // Detect and inject "Block u/NAME" into post overflow menu (r/popular only)
  function setupOverflowMenuBlock() {
    if (!isPopular()) return;

    // Click listener on overflow menu triggers
    document.body.addEventListener('click', async (e) => {
      const trigger = e.target.closest('shreddit-post-overflow-menu');
      if (!trigger) return;

      // Wait for menu to open (lazy-loaded)
      setTimeout(() => injectBlockMenuItem(trigger), 50);
    }, true); // capture phase to catch before menu opens

    // Also catch via MutationObserver for programmatic opens
    const menuObserver = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE && node.tagName === 'SHREDDIT-POST-OVERFLOW-MENU') {
            setTimeout(() => injectBlockMenuItem(node), 50);
          }
        }
      }
    });
    menuObserver.observe(document.body, { childList: true, subtree: true });
  }

  function injectBlockMenuItem(overflowMenu) {
    if (!isPopular()) return;

    // Find the parent shreddit-post to get author info
    const post = overflowMenu.closest('shreddit-post');
    if (!post) {
      rlog('trace', 'Overflow menu: no parent shreddit-post found');
      return;
    }

    const author = post.getAttribute('author');
    const authorId = post.getAttribute('author-id'); // t2_...
    const subredditName = post.getAttribute('subreddit-prefixed-name'); // r/subreddit
    const subredditId = post.getAttribute('subreddit-id'); // t5_...

    if (!author || author === '[deleted]' || author === '[removed]') {
      rlog('trace', 'Overflow menu: invalid author', { author });
      return;
    }

    // Reach into shadowRoot for the menu list
    let shadowRoot = overflowMenu.shadowRoot;
    if (!shadowRoot) {
      rlog('trace', 'Overflow menu: no shadowRoot');
      return;
    }

    // Probe for menu list in order: faceplate-menu, rpl-menu, ul[role=menu]
    let menuList = shadowRoot.querySelector('faceplate-menu') ||
                   shadowRoot.querySelector('rpl-menu') ||
                   shadowRoot.querySelector('ul[role=menu]');
    if (!menuList) {
      rlog('trace', 'Overflow menu: no menu list found');
      return;
    }

    // Check if already injected (both Block and Mute markers)
    if (menuList.querySelector('[data-rrg-menu="1"]') || menuList.querySelector('[data-rrg-menu="2"]')) {
      rlog('trace', 'Overflow menu: already injected', { author });
      return;
    }

    // Block user item (marker "1")
    const blockIconSVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2v2h8v1h-2v4h1c.9 0 1.65.58 1.9 1.39l2.36 2.36c.26.81.26 1.79 0 2.54l-2.36 2.36z"/></svg>`;
    const blockLi = createNativeMenuItem(
      `Block u/${author}`,
      blockIconSVG,
      '1',
      (div, li) => {
        overflowMenu.close?.();
        sendMessage({
          type: 'MANUAL_BLOCK',
          username: author,
          redditorId: authorId,
          csrfToken: getCsrfToken()
        }).then(response => {
          if (response?.success) {
            rlog('info', `Manual block succeeded u/${author}.`);
            showToast(`Blocked u/${author}`);
          } else {
            let reason = 'no response — worker unreachable';
            if (response) {
              if (response.rateLimited && response.retrySec) {
                reason = `mutation_cooldown, retry ${response.retrySec}s`;
              } else if (response.error) {
                reason = String(response.error);
              } else if (typeof response.status === 'string' && response.status) {
                reason = response.status;
              } else if (typeof response.status === 'number' && response.status !== 200) {
                reason = `HTTP ${response.status}`;
              } else {
                reason = 'unknown GraphQL error';
              }
            }
            const detail = {
              author,
              redditorId: authorId,
              status: response?.status,
              rateLimited: response?.rateLimited,
              retrySec: response?.retrySec,
              raw: response
            };
            rlog('error', `Manual block failed u/${author}. Reason: ${reason}.`, detail);
            showToast(`Failed to block u/${author} (${reason})`);
          }
        });
        rlog('info', 'Manual block menu item clicked', { author, authorId });
      }
    );
    menuList.appendChild(blockLi);
    rlog('trace', 'Overflow menu: injected Block item', { author, authorId });

    // Mute subreddit item (marker "2")
    if (subredditName && subredditId) {
      const muteIconSVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.3-3c0 3-2.54 5.1-5.3 5.1S6.7 14.1 6.7 11H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c3.28-.48 6-3.3 6-6.72h-1.7z"/></svg>`;
      const muteLi = createNativeMenuItem(
        `Mute ${subredditName}`,
        muteIconSVG,
        '2',
        (div, li) => {
          overflowMenu.close?.();
          sendMessage({
            type: 'MUTE_SUB',
            subredditId,
            subredditName,
            csrfToken: getCsrfToken()
          }).then(response => {
            if (response?.success) {
              // Hide all posts from this subreddit
              hideSubredditPosts(subredditId, subredditName);
              showToast(`Muted ${subredditName}`);
            } else {
              let reason = 'no response — worker unreachable';
              if (response) {
                if (response.rateLimited && response.retrySec) {
                  reason = `mutation_cooldown, retry ${response.retrySec}s`;
                } else if (response.error) {
                  reason = String(response.error);
                } else if (typeof response.status === 'string' && response.status) {
                  reason = response.status;
                } else if (typeof response.status === 'number' && response.status !== 200) {
                  reason = `HTTP ${response.status}`;
                } else {
                  reason = 'unknown GraphQL error';
                }
              }
              const detail = {
                subredditId,
                subredditName,
                status: response?.status,
                rateLimited: response?.rateLimited,
                retrySec: response?.retrySec,
                raw: response
              };
              rlog('error', `Mute subreddit failed ${subredditName}. Reason: ${reason}.`, detail);
              showToast(`Failed to mute ${subredditName} (${reason})`);
            }
          });
          rlog('info', 'Mute subreddit menu item clicked', { subredditName, subredditId });
        }
      );
      menuList.appendChild(muteLi);
      rlog('trace', 'Overflow menu: injected Mute item', { subredditName, subredditId });
    }
  }

  // Initialize overflow menu handler
  setupOverflowMenuBlock();

  // Load muted subreddits from background
  async function loadMutedSubs() {
    try {
      const response = await sendMessage({ type: 'GET_MUTED_SUBS' });
      if (response && response.mutedSubs) {
        mutedSubsCache.clear();
        response.mutedSubs.forEach(s => mutedSubsCache.set(s.id, s));
      }
    } catch (e) {
      rlog('warn', 'Failed to load muted subs', { error: e.message });
    }
  }
  // Check if a subreddit is muted
  function isSubMuted(subredditId) {
    return mutedSubsCache.has(subredditId);
  }

  // Create a native menu item row (shared for Block and Mute)
  function createNativeMenuItem(label, iconSVG, marker, handler) {
    const li = document.createElement('li');
    li.setAttribute('rpl', '');
    li.className = 'relative list-none mt-0';
    li.setAttribute('role', 'presentation');
    li.setAttribute('data-rrg-menu', marker);

    const div = document.createElement('div');
    div.setAttribute('role', 'menuitem');
    div.tabIndex = -1;
    div.className = 'text-secondary-plain hover:text-secondary-plain-hover active:bg-interactive-pressed hover:bg-neutral-background-hover hover:no-underline cursor-pointer flex justify-between relative px-md gap-xs py-2xs -outline-offset-1';
    div.style.paddingInlineEnd = '16px';

    const outerSpan = document.createElement('span');
    outerSpan.className = 'flex items-center gap-xs min-w-0 shrink';

    const iconSpan = document.createElement('span');
    iconSpan.className = 'flex shrink-0 items-center justify-center h-xl w-xl text-20 leading-4';
    iconSpan.setAttribute('aria-hidden', 'true');
    iconSpan.innerHTML = iconSVG;

    const labelStack = document.createElement('span');
    labelStack.className = 'flex flex-col justify-center min-w-0 shrink py-[0.375rem]';

    const labelSpan = document.createElement('span');
    labelSpan.className = 'text-body-2';
    labelSpan.textContent = label;

    const emptyCaption = document.createElement('span');
    emptyCaption.className = 'text-caption-1 text-secondary-plain-weak';

    labelStack.appendChild(labelSpan);
    labelStack.appendChild(emptyCaption);

    outerSpan.appendChild(iconSpan);
    outerSpan.appendChild(labelStack);

    const trailingSpan = document.createElement('span');
    trailingSpan.className = 'flex items-center shrink-0';
    const trailingInner = document.createElement('span');
    trailingInner.className = 'flex items-center justify-center h-lg';
    trailingSpan.appendChild(trailingInner);

    div.appendChild(outerSpan);
    div.appendChild(trailingSpan);
    li.appendChild(div);

    function handleActivate(ev) {
      if (ev.type === 'keydown' && ev.key !== 'Enter' && ev.key !== ' ') return;
      ev.stopPropagation();
      ev.preventDefault();
      handler(div, li);
    }

    div.addEventListener('click', handleActivate);
    div.addEventListener('keydown', handleActivate);

    return li;
  }

  // Hide all posts from a muted subreddit
  function hideSubredditPosts(subredditId, subredditName) {
    const posts = document.querySelectorAll('shreddit-post');
    let hidden = 0;
    for (const post of posts) {
      if (processedPosts.has(post)) continue;
      const postSubId = post.getAttribute('subreddit-id');
      if (postSubId === subredditId) {
        applyVerdict(post, subredditName, { verdict: 'muted', signals: ['muted_subreddit'], score: 99, subredditId });
        hidden++;
      }
    }
    if (hidden > 0) {
      rlog('info', 'Hidden posts from muted subreddit', { subredditId, hidden });
    }
  }

  // Unmute: restore all posts from a subreddit
  function unmuteSubreddit(subredditId, subredditName) {
    const posts = document.querySelectorAll('shreddit-post');
    let restored = 0;
    for (const post of posts) {
      const data = processedPosts.get(post);
      if (data && data.username === subredditName && data.verdict?.verdict === 'muted') {
        const placeholder = post.previousElementSibling;
        if (placeholder && placeholder.classList &&
            placeholder.classList.contains(`${CLASSES.COLLAPSED}-placeholder`)) {
          unhidePost(post, placeholder, subredditName);
          restored++;
        } else {
          // 'gone' mode: no placeholder, just unhide the post directly
          unhidePost(post, null, subredditName);
          restored++;
        }
      }
    }
    mutedSubsCache.delete(subredditId);
    rlog('info', 'Restored posts from unmuted subreddit', { subredditId, restored });
  }

  let processDebounceTimer = null;
  function debounceProcessPosts() {
    clearTimeout(processDebounceTimer);
    processDebounceTimer = setTimeout(processVisiblePosts, 100);
  }

  // Inject clickable author links on post listings/detail (comments excluded:
  // shreddit-comment already renders a native clickable author, ours was
  // redundant and broke comment layout)
  function injectAuthorLinks() {
    const posts = document.querySelectorAll('shreddit-post, shreddit-post-detail');
    let injected = 0;
    let skipped = 0;

    for (const el of posts) {
      // Defensive: never touch comment trees even if selector broadens later
      if (el.tagName === 'SHREDDIT-COMMENT' || el.closest('shreddit-comment')) {
        skipped++;
        continue;
      }
      const author = el.getAttribute('author');
      if (!author || author === '[deleted]' || author === '[removed]') {
        skipped++;
        continue;
      }

      // Already processed?
      if (el.querySelector('a.rrg-author-link[data-rrg-link="1"]')) {
        skipped++;
        continue;
      }

      const href = `https://www.reddit.com/user/${encodeURIComponent(author)}/`;
      const displayText = `u/${author}`;

      // 1. Post detail / comments pages: slot="authorName" exists — enhance in place
      const slotEl = el.querySelector('[slot="authorName"]');
      if (slotEl) {
        if (slotEl.tagName === 'A' && slotEl.getAttribute('href')?.includes(`/user/${author}/`)) {
          slotEl.classList.add(CLASSES.AUTHOR_LINK);
          slotEl.setAttribute('data-rrg-link', '1');
          slotEl.textContent = displayText;
        } else {
          const link = document.createElement('a');
          link.className = CLASSES.AUTHOR_LINK;
          link.href = href;
          link.target = '_self';
          link.rel = 'noopener';
          link.setAttribute('data-rrg-link', '1');
          link.textContent = displayText;
          slotEl.replaceWith(link);
        }
        injected++;
        rlog('trace', 'injectAuthorLinks', { author, tagName: el.tagName, method: 'slot-enhance' });
        continue;
      }

      // 2. Feed card (shreddit-post): NO slot="authorName" — insert AFTER subreddit link container
      // Live DOM: span[data-post-click-location="subreddit-link"] contains faceplate-hovercard
      //   (icon + r/sub) AND sibling rpl-hovercard (status icon, e.g. DumpsterFire).
      // Correct order: sub name - hovercard(s) - • - user link - • - timestamp
      // Fix: anchor on the WHOLE outer span container, insert after it (never between its children).
      let insertAnchor = null;
      let insertMethod = '';
      const outerContainer = el.querySelector('span[data-post-click-location="subreddit-link"]');
      if (outerContainer && outerContainer.parentNode) {
        insertAnchor = outerContainer;
        insertMethod = 'feed-insert-outer';
      } else {
        // Fallback: old inner behavior if outer container is absent
        const subredditAnchor = el.querySelector('a[data-testid="subreddit-name"]') ||
                                el.querySelector('span[data-post-click-location="subreddit-link"] a');
        if (subredditAnchor) {
          const hovercard = subredditAnchor.closest('faceplate-hovercard');
          insertAnchor = hovercard || subredditAnchor;
          insertMethod = 'feed-insert-inner';
        }
      }

      if (insertAnchor && insertAnchor.parentNode) {
        // Create separator + link
        const sep = document.createElement('span');
        sep.className = 'rrg-author-sep';
        sep.setAttribute('data-rrg-link', '1');
        sep.textContent = '•';

        const link = document.createElement('a');
        link.className = CLASSES.AUTHOR_LINK;
        link.href = href;
        link.target = '_self';
        link.rel = 'noopener';
        link.setAttribute('data-rrg-link', '1');
        link.textContent = displayText;

        // Insert AFTER the anchor (outer container includes all hovercards/status icons)
        insertAnchor.parentNode.insertBefore(sep, insertAnchor.nextSibling);
        insertAnchor.parentNode.insertBefore(link, sep.nextSibling);
        injected++;
        rlog('trace', 'injectAuthorLinks', { author, tagName: el.tagName, method: insertMethod });
        continue;
      }

      // 3. No subreddit anchor found — try existing author link
      const existingLink = el.querySelector('a[href*="/user/"]');
      if (existingLink) {
        if (existingLink.getAttribute('href')?.includes(`/user/${author}/`)) {
          existingLink.classList.add(CLASSES.AUTHOR_LINK);
          existingLink.setAttribute('data-rrg-link', '1');
          existingLink.textContent = displayText;
        } else {
          const link = document.createElement('a');
          link.className = CLASSES.AUTHOR_LINK;
          link.href = href;
          link.target = '_self';
          link.rel = 'noopener';
          link.setAttribute('data-rrg-link', '1');
          link.textContent = displayText;
          existingLink.replaceWith(link);
        }
        injected++;
        rlog('trace', 'injectAuthorLinks', { author, tagName: el.tagName, method: 'enhanced-existing' });
        continue;
      }

      // 4. No anchor at all — skip (don't destroy anything)
      rlog('trace', 'injectAuthorLinks: no anchor found', { author, tagName: el.tagName, method: 'skipped-no-anchor' });
      skipped++;
    }

    if (injected > 0) {
      rlog('debug', 'injectAuthorLinks summary', { injected, skipped, isPopular: isPopular() });
    }

    return injected;
  }

  function processVisiblePosts() {
    // ALWAYS inject author links first (all pages)
    injectAuthorLinks();

    // Gate scoring to r/popular only
    if (!isPopular()) {
      if (!linkOnlyModeLogged) {
        rlog('debug', 'link-only mode, scoring skipped', { pathname: location.pathname });
        linkOnlyModeLogged = true;
      }
      return;
    }

    linkOnlyModeLogged = false;

    const posts = document.querySelectorAll('shreddit-post, shreddit-comment');
    const usernames = [];
    const authorIds = {}; // username -> authorId
    const postElements = [];
    let skipped = 0;
    let mutedSkipped = 0;
    let patternFiltered = 0;

    for (const post of posts) {
      if (processedPosts.has(post)) {
        skipped++;
        continue;
      }

      // Skip posts from muted subreddits
      const postSubId = post.getAttribute('subreddit-id');
      if (postSubId && isSubMuted(postSubId)) {
        mutedSkipped++;
        continue;
      }

      // Skip posts matching subreddit filter patterns (local-only, no API calls)
      const postSubName = post.getAttribute('subreddit-prefixed-name') || post.getAttribute('subreddit-name') || '';
      const bareSubName = postSubName.replace(/^r\//, '');
      let patternMatched = false;
      if (bareSubName && subFilterPatterns.length > 0) {
        for (const { regex, pattern } of subFilterPatterns) {
          if (regex.test(bareSubName)) {
            patternMatched = true;
            // Apply muted verdict path locally - no API call, no verdict cache, no blocklog
            applyVerdict(post, bareSubName, { verdict: 'muted', signals: [`subreddit_filter:${pattern}`], score: 99, subredditId: postSubId });
            rlog('trace', 'Post hidden by subreddit filter pattern', { subreddit: bareSubName, pattern, postId: post.id });
            break;
          }
        }
      }
      if (patternMatched) {
        patternFiltered++;
        continue;
      }

      const extracted = extractAuthor(post);
      if (extracted && extracted.author) {
        usernames.push(extracted.author);
        if (extracted.authorId) {
          authorIds[extracted.author] = extracted.authorId;
        }
        postElements.push({ post, username: extracted.author });
        feedRepetition.set(extracted.author, (feedRepetition.get(extracted.author) || 0) + 1);
      } else {
        skipped++;
        rlog('trace', 'extractAuthor returned null', { tagName: post.tagName, className: post.className });
      }
    }

    rlog('debug', 'processVisiblePosts', { total: posts.length, new: usernames.length, skipped, mutedSkipped, patternFiltered, usernames: usernames.slice(0, 10) });

    if (usernames.length > 0) {
      checkUsers(usernames, postElements, authorIds);
    }
  }

  function reprocessVisiblePosts() {
    rlog('info', 'Reprocessing visible posts due to settings change');
    processedPosts = new WeakMap();
    feedRepetition.clear();
    linkOnlyModeLogged = false;
    processVisiblePosts();
  }

  // Extract CSRF token from document.cookie (regex, no logging)
  function getCsrfToken() {
    const match = document.cookie.match(/csrf_token=([^;]+)/);
    return match ? match[1] : null;
  }

  function extractAuthor(element) {
    if (element.tagName === 'SHREDDIT-POST' || element.tagName === 'SHREDDIT-COMMENT') {
      const author = element.getAttribute('author');
      const authorId = element.getAttribute('author-id'); // t2_... format
      if (author) {
        rlog('trace', 'extractAuthor success (attribute)', { tagName: element.tagName, author, authorId });
        return { author, authorId };
      }
    }

    const authorEl = element.querySelector('.author, [data-author], ._2tbHP6ZydRpjI44J3syuqC');
    if (authorEl) {
      const author = authorEl.getAttribute('data-author') ||
                     authorEl.getAttribute('author') ||
                     authorEl.textContent?.trim();
      if (author) {
        rlog('trace', 'extractAuthor success (fallback)', { tagName: element.tagName, method: 'querySelector', author });
        return { author, authorId: null };
      }
    }

    const dataAuthor = element.getAttribute('data-author');
    if (dataAuthor) {
      rlog('trace', 'extractAuthor success (data-author)', { tagName: element.tagName, author: dataAuthor });
      return { author: dataAuthor, authorId: null };
    }

    rlog('trace', 'extractAuthor failed', { tagName: element.tagName, className: element.className });
    return null;
  }

  async function checkUsers(usernames, postElements, authorIds = {}) {
    const feedRepMap = {};
    for (const name of usernames) {
      feedRepMap[name] = feedRepetition.get(name) || 0;
    }

    const csrfToken = getCsrfToken();

    rlog('info', 'Sending CHECK_USERS to background', { usernames, feedRepetition: feedRepMap, authorIds, hasCsrf: !!csrfToken });

    const response = await sendMessage({
      type: 'CHECK_USERS',
      usernames,
      feedRepetition: feedRepMap,
      authorIds,
      csrfToken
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
        attachAuthorHoverCard(post, username, verdict);
        break;
      case 'hidden':
      case 'muted':
        collapsePost(post, username, verdict);
        attachAuthorHoverCard(post, username, verdict);
        break;
      case 'allow':
        attachAuthorHoverCard(post, username, verdict);
        break;
      default:
        break;
    }
  }

  function removeExistingStyles(post) {
    post.classList.remove(CLASSES.HIGHLIGHT, CLASSES.COLLAPSED);
    // Clean up display:none from previous 'gone' mode collapses
    if (post.dataset.rrgGone) {
      post.style.display = '';
      delete post.dataset.rrgGone;
    }
    // Hover cards are appended to body; clean up only cards for THIS post's username
    const postData = processedPosts.get(post);
    if (postData && postData.username) {
      const stale = document.querySelectorAll('.' + CLASSES.TOOLTIP + '[data-rrg-username]');
      stale.forEach(el => {
        if (el.dataset.rrgUsername === postData.username) el.remove();
      });
    }
    // Remove placeholder — it's a sibling before the post, not a child
    const placeholderSibling = post.previousElementSibling;
    if (placeholderSibling && placeholderSibling.classList &&
        placeholderSibling.classList.contains(`${CLASSES.COLLAPSED}-placeholder`)) {
      placeholderSibling.remove();
    }
  }

  function highlightPost(post, username, verdict) {
    post.classList.add(CLASSES.HIGHLIGHT);
  }

  function attachAuthorHoverCard(post, username, verdict) {
    try {
      let showTimer = null;
      let card = null;
      let activeAnchor = null;

      function createCard() {
        const el = document.createElement('div');
        el.className = CLASSES.TOOLTIP;
        el.setAttribute('role', 'tooltip');
        el.dataset.rrgUsername = username;

        const isMuted = verdict.verdict === 'allow';
        if (isMuted) el.classList.add('rrg-tooltip--muted');

        // Username — textContent only, never innerHTML
        const hdr = document.createElement('div');
        hdr.className = 'rrg-tooltip-header';
        hdr.textContent = username;
        el.appendChild(hdr);

        // Score vs threshold
        const threshold = settings?.thresholds?.blockThreshold || 3;
        const score = verdict.score != null ? verdict.score : 0;
        const scoreRow = document.createElement('div');
        scoreRow.className = 'rrg-tooltip-score';
        scoreRow.textContent = 'Score ' + score + ' / ' + threshold;
        el.appendChild(scoreRow);

        // Signals
        const SIGNAL_LABELS = {
          high_karma: 'High total karma',
          high_velocity: 'High karma velocity',
          link_heavy: 'Link-heavy poster',
          feed_repetition: 'Repeated in feed',
          generated_username: 'Generated username pattern',
          allowlisted: 'Allowlisted',
          no_data: 'No user data available',
          suspended: 'Suspended account',
          age_lt_7d: 'Account under 7 days old'
        };
        const signals = verdict.signals || [];
        if (signals.length > 0) {
          const ul = document.createElement('ul');
          ul.className = 'rrg-tooltip-signals';
          for (const sig of signals) {
            const li = document.createElement('li');
            li.textContent = SIGNAL_LABELS[sig] || sig;
            if (!isMuted) li.classList.add('rrg-signal--fired');
            ul.appendChild(li);
          }
          el.appendChild(ul);
        } else if (isMuted) {
          const none = document.createElement('div');
          none.className = 'rrg-tooltip-none';
          none.textContent = 'No signals fired';
          el.appendChild(none);
        }

        // Mode
        const modeRow = document.createElement('div');
        modeRow.className = 'rrg-tooltip-mode';
        modeRow.textContent = 'Mode: ' + currentMode;
        el.appendChild(modeRow);

        return el;
      }

      function positionCard(anchorEl) {
        if (!card || !anchorEl) return;
        const r = anchorEl.getBoundingClientRect();
        rlog('trace', 'hoverCard positionCard', { username, rect: { top: r.top, right: r.right, bottom: r.bottom, left: r.left, width: r.width, height: r.height } });
        let top = r.bottom + 6;
        let left = r.left;
        // Clamp to viewport
        const cw = window.innerWidth;
        const ch = window.innerHeight;
        if (left + 300 > cw) left = cw - 308;
        if (left < 4) left = 4;
        // If card would overflow bottom, flip above
        if (top + 220 > ch) top = r.top - 6;
        card.style.top = top + 'px';
        card.style.left = left + 'px';
        rlog('trace', 'hoverCard positioned', { username, top: card.style.top, left: card.style.left });
      }

      function showForAnchor(anchorEl) {
        if (anchorEl === activeAnchor) return;
        activeAnchor = anchorEl;
        clearTimeout(showTimer);
        rlog('trace', 'hoverCard showForAnchor', { username, anchorTag: anchorEl.tagName, anchorText: anchorEl.textContent });
        showTimer = setTimeout(() => {
          if (card) card.remove();
          card = createCard();
          document.body.appendChild(card);
          positionCard(anchorEl);
          // Use class toggle — CSS .rrg-tooltip--visible has opacity:1 !important
          card.classList.add('rrg-tooltip--visible');
          rlog('trace', 'hoverCard shown', { username, top: card.style.top, left: card.style.left });
        }, 200);
      }

      function hideCard() {
        activeAnchor = null;
        clearTimeout(showTimer);
        if (card) {
          rlog('trace', 'hoverCard hiding', { username });
          card.classList.remove('rrg-tooltip--visible');
          const ref = card;
          setTimeout(() => { if (ref.parentNode) ref.remove(); }, 200);
          card = null;
        }
      }

      // Delegate via mouseover/mouseout on post (survives React re-render replacing the link)
      post.addEventListener('mouseover', (e) => {
        const link = e.target.closest('a.rrg-author-link');
        if (link) {
          rlog('trace', 'hoverCard mouseover', { username, linkText: link.textContent });
          showForAnchor(link);
        }
      });

      post.addEventListener('mouseout', (e) => {
        const related = e.relatedTarget;
        // Hide if: left the window, left the post, or moved to a non-link area
        if (!related || !post.contains(related) || !related.closest('a.rrg-author-link')) {
          hideCard();
        }
      });

      // Reposition on scroll while visible
      post.addEventListener('scroll', () => {
        if (card && card.classList.contains('rrg-tooltip--visible')) {
          const anchorEl = post.querySelector('a.rrg-author-link');
          if (anchorEl) positionCard(anchorEl);
        }
      }, { passive: true });

      rlog('trace', 'attachAuthorHoverCard: delegated listeners attached', { username, postTag: post.tagName, verdict: verdict.verdict, score: verdict.score, signals: verdict.signals });
    } catch (e) {
      rlog('error', 'attachAuthorHoverCard: exception during setup', { username, error: e.message, stack: e.stack });
    }
  }

  function collapsePost(post, username, verdict) {
    post.classList.add(CLASSES.COLLAPSED);

    if (hiddenPostDisplay === 'gone') {
      // 'gone' mode: hide post entirely, no placeholder node
      post.style.display = 'none';
      post.dataset.rrgGone = '1';
      rlog('debug', 'Post hidden (gone mode)', { username });
      return;
    }

    // 'placeholder' mode: create collapsed tile with Show & restore / Not a bot + reason
    const placeholder = document.createElement('div');
    placeholder.className = `${CLASSES.COLLAPSED}-placeholder`;
    placeholder.dataset.rrgUsername = username;

    _buildPlaceholderClasses(placeholder, username, verdict);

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

  // Build placeholder using CSS classes (default approach)
  function _buildPlaceholderClasses(placeholder, username, verdict) {
    placeholder.innerHTML = `
      <div class="rrg-placeholder-content">
        <span class="rrg-placeholder-text">Hidden: suspected repost bot (${escapeAttr(username)})</span>
        <div class="rrg-placeholder-actions">
          <button class="${CLASSES.UNHIDE_BTN}" data-username="${escapeAttr(username)}" title="Show this post and stop hiding this user's future posts. This action is logged.">Show &amp; restore</button>
          <button class="${CLASSES.UNDO_BTN}" data-username="${escapeAttr(username)}" title="Add to allowlist — this user will never be flagged again">Not a bot</button>
        </div>
        <div class="rrg-placeholder-reason">${buildReasonText(verdict)}</div>
      </div>
    `;
  }

  function escapeAttr(str) {
    return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function unhidePost(post, placeholder, username) {
    post.style.display = '';
    post.classList.remove(CLASSES.COLLAPSED);
    if (post.dataset.rrgGone) {
      delete post.dataset.rrgGone;
    }
    if (placeholder) {
      placeholder.remove();
    }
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
        if (placeholder && placeholder.classList &&
            placeholder.classList.contains(`${CLASSES.COLLAPSED}-placeholder`)) {
          unhidePost(post, placeholder, username);
        } else {
          // 'gone' mode: no placeholder, just unhide the post directly
          unhidePost(post, null, username);
        }
      }
    }
  }

  function buildReasonText(verdict) {
    const signals = verdict.signals || [];
    const signalLabels = {
      high_karma: 'High karma',
      high_velocity: 'High velocity',
      link_heavy: 'Link-heavy',
      feed_repetition: 'Feed repetition',
      generated_username: 'Suspicious username',
      muted_subreddit: 'Muted subreddit'
    };
    return signals.map(s => {
      if (s.startsWith('subreddit_filter:')) {
        const pattern = s.slice('subreddit_filter:'.length);
        return `Subreddit filter: ${pattern}`;
      }
      return signalLabels[s] || s;
    }).join(', ');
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
    return element.tagName === 'SHREDDIT-POST' || element.tagName === 'SHREDDIT-COMMENT' || element.tagName === 'SHREDDIT-POST-DETAIL';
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