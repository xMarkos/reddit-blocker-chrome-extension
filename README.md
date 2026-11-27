# Reddit Repost Guard

A Chrome extension that spots repost bots in Reddit's `r/popular` feed as you scroll — highlighting them, hiding them, and optionally hard-blocking their accounts through Reddit itself.

No build step, no dependencies, no telemetry. Just vanilla JavaScript and a Manifest V3 service worker.

![Popup](docs/extension-01.png)

## Why

`r/popular` is a firehose of reposted content, much of it posted by karma-farming bot accounts. Reddit's own tools are reactive: you have to notice a suspicious account, open its profile, and block it manually — every time.

This extension does that reconnaissance automatically. It scores every author you scroll past against a handful of bot-like signals, and only acts when several of them line up. In its strongest mode it issues a real Reddit block, so the account disappears from your feed on every device, including the mobile app.

## Features

- **Real-time detection while scrolling** — a `MutationObserver` watches the feed and evaluates authors as tiles appear; nothing to click, no manual scanning.
- **Multi-signal scoring, not single-rule blocking** — karma, karma velocity, link-heavy posting, in-session repetition, and generated-looking usernames. An account is only flagged when several signals agree.
- **Three escalating modes** — Watch (highlight), Soft (auto-hide with restore), Hard (hide + real Reddit block).
- **Manual actions in the native overflow menu** — a `Block u/…` item on every post and a `Mute r/…` item for the subreddit, injected into Reddit's own menu. Both confirm with a toast and report the real failure reason if something goes wrong.
- **Failed blocks retry themselves** — verdicts hidden in Soft mode, legacy verdicts, and blocks that failed on rate limits are re-attempted the next time you scroll past the account in Hard mode. Rate-limit cooldowns are respected.
- **Two ways to hide a post** — a collapsed placeholder tile with **Show & restore** and **Not a bot** buttons, or remove it from the feed entirely.
- **Subreddit muting and filtering** — mute a subreddit from the post menu, or keep a list of regex patterns that hide matching subreddits locally.
- **Allowlist** — protect specific users from ever being flagged.
- **Kill switch** — if more than 20% of recent actions get restored, the extension pauses itself and shows `PAUSED` on the badge.
- **Throttling that survives the service worker** — a persistent token bucket (30 requests/min, burst 6) with a queue, plus exponential backoff on `429` and on GraphQL mutation rate limits.
- **Local caching** — user data for 7 days, verdicts for 30 days, so the same author is never re-fetched needlessly.
- **Full log with import/export** — inspect, restore, and back up everything from the options page.
- **Custom CSS override** — restyle the placeholder tiles without forking the extension.

### Options

![Detection thresholds](docs/options-01.png)

![Behavior and custom CSS](docs/options-02.png)

## Modes

| Mode | What happens | Network calls |
| --- | --- | --- |
| **Watch** (default) | Suspected bots get a yellow border and a hover card with the signals that fired. | Reads only |
| **Soft** | Matching posts are collapsed/hidden with restore controls. | Reads only |
| **Hard** | Same as Soft, plus a real Reddit block via GraphQL — *only* if **Enable hard blocking** is turned on. | Reads + blocks |

Hard mode is opt-in twice on purpose: selecting the mode is not enough, the toggle must also be enabled.

## Scoring

Every signal contributes to a score; the default action threshold is **3**.

| Signal | Default threshold |
| --- | --- |
| Total karma (link + comment) | ≥ 700,000 |
| Karma velocity | ≥ 300/day, over `max(account age, 90 days)` |
| Link-heavy posting | link karma ≥ 3× comment karma, and ≥ 150,000 link karma |
| In-session repetition | same author seen ≥ 3 times |
| Generated username | `+0.5` for letter-prefixed names with 2+ digits/underscores |

**Never blocked, regardless of score:** accounts younger than 7 days, deleted or suspended accounts, allowlisted users, previously restored users, and any single-signal match. Thresholds are all adjustable with live sliders on the options page.

## Installation

The extension is distributed as source and loaded unpacked — there is no store listing and no build step.

1. **Get the code**

   ```bash
   git clone https://github.com/xMarkos/reddit-blocker-chrome-extension.git
   ```

   Or download the ZIP from GitHub and extract it.

2. **Open the extensions page**

   - Chrome / Edge / Brave: `chrome://extensions/` (Edge: `edge://extensions/`)
   - Firefox does not support this extension as-is (MV3 service-worker differences).

3. **Enable Developer mode** — the toggle in the top-right corner.

4. **Click "Load unpacked"** and select the **`extension/`** folder inside the repository. Select the folder itself, not the repository root.

5. **Pin the extension** — click the puzzle-piece icon in the toolbar and pin *Reddit Repost Guard*.

6. **Open <https://www.reddit.com/r/popular>**, scroll, and watch the badge. The popup shows how many authors were checked and what was hidden.

To update later: `git pull`, then press the reload icon on the extension's card in `chrome://extensions/`.

## Usage

- **Popup** (toolbar icon): switch modes, toggle hard blocking, see today's stats and the last 20 actions. The full log lives behind **Full Log**.
- **Options** (`Details → Extension options`, or the link in the popup): thresholds, hidden-post display, custom CSS, logging level, allowlist, muted subreddits, filter patterns, action log, import/export, and the danger zone.
- **Post menu**: open a post's `⋯` menu and use **Block u/…**, or **Mute r/…** for the subreddit.

Start in Watch mode for a day or two. If the highlighted accounts really are bots, move to Soft, then Hard. If you see false positives, raise the karma/velocity thresholds or add the account to the allowlist.

## How it works

```
content.js  ── watches the DOM, collects authors ──▶  background.js
    ▲                                                  │
    │                                                  ├─▶ IndexedDB (users, verdicts, blocklog)
    └──────── verdicts, toasts, UI ◀───────────────────┤
                                                       └─▶ reddit.com (reads + optional blocks)
```

- All network access lives in the service worker, with `credentials: include`. The content script never issues cross-origin requests.
- Posts are matched by the `shreddit-post` element and its `author` attribute — never by Reddit's churning CSS class names.
- Users and verdicts are stored in IndexedDB (`repostGuard`); settings, stats, and the allowlist live in `chrome.storage.local`. Nothing leaves the browser.
- GraphQL mutations are rate-limited separately from reads, with backoff persisted across service-worker suspends.

## Fully vibe coded

This project was **built end-to-end with AI coding agents** — the architecture, the scoring logic, the DOM integration, the UI, and the debugging were all produced through agent sessions, with a human setting direction, testing in the browser, and deciding what shipped. It is vibe coding in the literal sense: no hand-authored boilerplate, no framework scaffolding, no team of engineers.

That has consequences worth stating plainly:

- The code favors defensive `try/catch` and explicit comments over cleverness, because it was written to be reasoned about by agents as much as by people.
- It targets Reddit's **undocumented** internal APIs and custom elements. Reddit changes these without notice, so expect occasional breakage.
- Review it before trusting it with a logged-in Reddit session. That is good advice for any extension, and especially for one that can issue blocks on your behalf.

## Privacy

- No analytics, telemetry, or third-party requests. The only host it contacts is `reddit.com`.
- No data is uploaded anywhere; everything stays in your browser profile.
- The extension only acts on accounts you scroll past, and only blocks when you explicitly enable hard blocking.

## Limitations

- Designed for `r/popular`; other Reddit surfaces are not a supported target.
- Hard blocking depends on Reddit's internal GraphQL mutation. It can fail on rate limits or when Reddit changes the schema — failures are surfaced in the toast and console rather than silently swallowed.
- Daily block caps set by Reddit are honored; capped accounts are retried later rather than hammered.

## License

MIT — see [LICENSE](LICENSE).

## Disclaimer

This extension uses undocumented Reddit endpoints and can perform real account blocks on your behalf. Use at your own risk. Reddit may change or remove these APIs at any time, and the authors are not responsible for any consequences to your Reddit account.
