# Reddit Repost Guard

A Manifest V3 browser extension that detects and hides suspected repost bots on Reddit's r/popular feed.

## Features

- **Real-time detection**: Monitors posts as you scroll using MutationObserver
- **Smart scoring**: Evaluates authors against 5 signals (karma, velocity, link-heavy, feed repetition, username pattern)
- **Three modes**:
  - **Watch** (default): Highlights suspected bots with yellow border + tooltip
  - **Soft**: Auto-collapses posts with "Unhide" and "Undo" buttons
  - **Hard**: Soft mode + permanently blocks users via Reddit API (requires opt-in)
- **Rate limiting**: Token bucket (8 req/min, burst 4) persisted across service worker restarts
- **Caching**: User data cached 7 days, verdicts cached 30 days
- **Kill-switch**: Auto-pauses if >20% of actions are restored in 24h
- **Allowlist**: Protect specific users from detection
- **Full logging**: View, export, import, and restore actions
- **Zero dependencies**: Vanilla JS only

## Installation

1. Clone or download this repository
2. Open Chrome and navigate to `chrome://extensions/`
3. Enable **Developer mode** (toggle in top right)
4. Click **Load unpacked**
5. Select the `extension/` folder
6. The extension icon should appear in your toolbar

## Usage

1. Navigate to `https://www.reddit.com/r/popular` (or any `/r/popular*` page)
2. Scroll - the extension will automatically analyze post authors
3. Click the extension icon to see stats and recent actions
4. Right-click the icon → **Options** for full configuration

## Default Thresholds

| Signal | Threshold | Description |
|--------|-----------|-------------|
| **Total Karma** | ≥ 700,000 | Combined link + comment karma |
| **Velocity** | ≥ 300/day | Total karma ÷ max(account age, 90 days) |
| **Link/Comment Ratio** | ≥ 3× | Link karma ≥ 3 × comment karma |
| **Min Link Karma** | ≥ 150,000 | Required for link-heavy signal |
| **Feed Repetition** | ≥ 3 | Same author appears 3+ times in session |
| **Username Pattern** | +0.5 | `/^[A-Za-z]+[_\d]{2,}$/` (letters + 2+ digits/underscores) |
| **Block Threshold** | ≥ 3 | Total score to trigger action |

## Scoring Logic

Each signal = 1 point (username pattern = 0.5 tiebreaker). Score ≥ 3 triggers action based on mode.

**Short-circuits (always allow):**
- Account < 7 days old
- Suspended/deleted (no data)
- Allowlisted users
- Previously restored users
- Verified/employee/friend flags (if present in API response)

## Configuration

### Options Page (`chrome://extensions/` → Details → Extension options)

**Detection Thresholds** - Adjust all 7 sliders with live preview
**Behavior** - Toggle hard blocking (only works in Hard mode)
**Allowlist** - Add/remove usernames (prefix `u/` optional)
**Action Log** - View full history with restore buttons
**Import/Export** - Backup/restore all data as JSON
**Danger Zone** - Clear caches or reset everything

### Popup (toolbar icon)

- Quick mode switch (Watch/Soft/Hard)
- Hard block toggle
- Today's stats (checked/hidden)
- Recent 10 actions
- Links to Options and Full Log

## Data Storage (chrome.storage.local)

| Key | TTL | Description |
|-----|-----|-------------|
| `users` | 7 days | `{name: {link, comment, created, isSuspended, ts}}` |
| `verdicts` | 30 days | `{name: {verdict, signals, score, ts}}` |
| `blocklog` | 500 entries | `[{user, signals, mode, verdict, timestamp}]` |
| `allowlist` | - | `['username', ...]` |
| `settings` | - | Mode, thresholds, toggles |
| `stats` | Daily reset | `{checkedToday, hiddenToday, date}` |
| `tokenBucket` | - | Rate limiter state |

## API Calls (Background Only)

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/api/info?names=a,b,c` | GET | Batch user lookup (up to 50) |
| `/user/USERNAME/about.json` | GET | Fallback single user lookup |
| `/api/block_user` | POST | Block user (Hard mode only) |

All requests use `credentials: include` for Reddit session cookies.

## Rate Limiting

- **Token bucket**: 8 requests/minute, burst of 4
- **Queue**: Max 100 pending requests (persisted to storage)
- **Throttle**: 1 batch/second max
- Survives service worker sleep/wake cycles

## Kill Switch

If `restores / total_actions > 20%` in last 24 hours:
- Extension pauses automatically
- Badge shows "PAUSED"
- User must manually resume in Options

## File Structure

```
extension/
├── manifest.json      # MV3 manifest
├── background.js      # Service worker (all network, logic)
├── content.js         # Content script (DOM observation, UI)
├── styles.css         # Injected styles
├── popup.html         # Toolbar popup
├── popup.js           # Popup logic
├── options.html       # Full options page
├── options.js         # Options logic
├── README.md          # This file
└── icons/             # Extension icons (add your own)
```

## Permissions

- `storage` - All persistent data
- `alarms` - Daily stats reset
- `action` - Toolbar icon/badge
- `host_permissions: https://www.reddit.com/*` - API access

## Privacy

- No external requests except to `reddit.com`
- No analytics, tracking, or telemetry
- All data stored locally in browser
- No cookies sent from content script (all fetch in background)

## Development

```bash
# No build step required - vanilla JS
# Edit files directly in extension/
# Reload extension in chrome://extensions/ after changes
```

## Troubleshooting

**"Extension not working on r/popular"**
- Ensure you're on `https://www.reddit.com/r/popular` (not old.reddit.com)
- Check Developer Tools → Console for errors
- Try refreshing the page

**"No users being checked"**
- Open popup → verify "Checked" counter increases
- Check background console (Service Worker → Inspect views)
- Verify you're logged into Reddit (API needs session)

**"Hard block not working"**
- Must be in **Hard** mode
- Must enable **Hard Block** toggle in popup/options
- Requires Reddit session with block permissions

**"False positives"**
- Add user to Allowlist in Options
- Adjust thresholds (raise karma/velocity requirements)
- Switch to Watch mode for manual review

## License

MIT License - Feel free to modify and distribute.

## Disclaimer

This extension interacts with Reddit's undocumented APIs. Use at your own risk. Reddit may change APIs without notice. The author is not responsible for any account actions taken by Reddit.