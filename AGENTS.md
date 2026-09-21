# AGENTS.md — reddit-repost-guard

Browser extension (Manifest V3, vanilla JS, no build step) that evaluates
`r/popular` post authors while scrolling and highlights / hides suspected
repost bots. Optional hard-block via Reddit API behind explicit opt-in.

## Layout

- `extension/` — the extension itself (owned by fix-1 while building, do not edit concurrently)
  - `manifest.json` — MV3, `host_permissions: reddit.com`, content script on `/r/popular*`, SW background
  - `background.js` — ONLY place that fetches Reddit; token bucket 30 req/min cap 6, 429 exponential backoff (Retry-After, max 5min, persisted), queue in `chrome.storage.local`
  - `content.js` — `MutationObserver` on `document.body`, reads `shreddit-post[author]`, batches unseen authors to background, collapses/highlights tiles
  - `popup.html/.js`, `options.html/.js`, `styles.css`
  - `README.md` — load-unpacked instructions
- `AGENTS.md` (this file) — repo conventions

## Key decisions (do not regress)

1. `shreddit-post` + `author` attribute is the selector. Never key on Reddit CSS classes (they churn).
2. All network (`/user/*/about.json`, GraphQL `UpdateRedditorBlockState` for hard-block) lives in the background SW with `credentials:include` (SW-first confirmed working; content-script same-origin fallback kept). Content script never fetches cross-origin. Dead: `/api/info?names=` (HTML 404), REST `/api/block_user` (403).
3. Scoring: total>=700k (1), velocity>=300/d over max(age,90d) (1), link-heavy (1), session repetition>=3 (1), generated username (0.5). Threshold >=3.
4. NEVER-block short-circuit: age<7d, deleted/no-data, allowlisted, previously restored. No single-signal blocks.
5. Modes: `watch` (highlight only, DEFAULT) → `soft` (auto-hide + Undo toast) → `hard` (soft + GraphQL `UpdateRedditorBlockState`, requires `hardBlockEnabled=false` by default). Kill-switch pauses on >20% restores/24h.
6. Storage is `chrome.storage.local` throughout: `users` (TTL 7d), `verdicts` (TTL 30d, single object per user), `blocklog[]` capped 500 transition-only (log on new/changed verdict or changed signals; dedupe batch, cache-first, allows never logged), `allowlist[]`, `settings{}`, `stats{}`.

## Commands

No npm / build. Test by loading unpacked:
1. `chrome://extensions` → Developer mode → Load unpacked → select `extension/`
2. Open `https://www.reddit.com/r/popular`, scroll, check badge `hidden/checked`, popup log, options thresholds.

## Conventions for agents

- Keep vanilla JS, defensive `try/catch`, no new deps without asking.
- Throttle compliance is mandatory — never re-fetch a user within 24h TTL, batch names, 1 batch/sec max.
- Copy edits must not change layout intent; visual changes go through designer lane.
- Before broad refactors, check Background Job Board for active `extension/` writers.
- Lane transport failure (socket/TLS/API error) is never silent: report the failure, retry or revive the lane, and if the route stays broken, do the bounded work directly or re-spec the lane — the failed objective must always produce visible output, never a gap.

## Git (user-approved)

- Commit straight to `master`, no branches, no PRs. Keep history simple and clean.
- Commit after each implemented feature or bug fix (orchestrator or lane owner runs the commit once the lane's verification passes).
- One feature or fix per commit — never bundle separate features in one commit, so each can be reverted independently.
- Before committing: `git status` + `git diff --stat` + `git log --oneline -5`. Stage only intended files (`git add <paths>`); never `git add -A` while another lane owns `extension/` — check the Background Job Board first.
- Never commit secrets or local-only artifacts.
