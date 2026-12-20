# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [1.3.0] - 2026-12-20

### Added
- `/livez` (no database access) and `/readyz` (pings the database, answers 503 while shutting down). The container health check and the CI container check use them; `/api/health` is unchanged.
- Graceful shutdown on `SIGTERM` and `SIGINT`: readiness fails, idle connections close, requests in flight finish, the relay timer stops and the database closes. After 10 seconds the rest is closed and the process exits with code 1. CI stops the container and checks the exit code.
- JSON logs with pino: a request id on every request (a plain `X-Request-Id` is kept, otherwise one is created and returned), redaction of authorization headers, cookies, passwords, tokens and secrets, and events for startup, shutdown, rejected requests and rate limits. `LOG_LEVEL` sets the level; tests run silent.
- Rate limits on relay cycles and batch replays, and on the other routes that change data, answering `429` with `Retry-After`. `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_EXPENSIVE_MAX` and `RATE_LIMIT_WRITE_MAX` set them.
- `TRUST_PROXY` (a number of proxy hops) and `CORS_ORIGINS` (an explicit origin list). Both are off by default.
- An optional `Idempotency-Key` header on `POST /api/orders`: the same key and order returns the first response, the same key with a different order returns `422`. Keys are kept for 24 hours in SQLite, in the same transaction as the order.
- A strong `ETag` on the retry policy and an optional `If-Match` on changing or resetting it, answering `412` when the policy changed after it was read.
- An error summary that takes focus, with a link to each field and the same text beside it, on the fault simulator forms.
- A request for persistent browser storage after the first workspace save, with the browser's answer shown in the workspace status.
- A message for a full browser store that says to export a backup and free space, and one for a store updated by a newer tab.

### Changed
- API errors are `application/problem+json` with `type`, `title`, `status`, `detail` and `instance`, and keep `success` and `error`. A server fault returns a generic message; the stack and the cause go to the log.
- Request bodies must be JSON (`415`) and are limited to 64 KB (`413`). Unknown fields in a request body and unknown query parameters are rejected with `400`, and an order has limits on its customer id, item count and item names.
- Every response carries `X-Content-Type-Options`, `Strict-Transport-Security`, `Referrer-Policy`, `Permissions-Policy` and `Cross-Origin-Opener-Policy`; API responses are `no-store`; the HTML the server hands out uses the same content security policy as the Pages build. CORS headers are no longer sent unless `CORS_ORIGINS` lists the origin.
- SQLite connections set `busy_timeout` and `foreign_keys` as well as WAL and `synchronous=NORMAL`, and the schema is versioned with `user_version` (a database from before versions existed is upgraded in place).
- The client reads `application/problem+json` errors and falls back to `detail` when a response has no `error` field.

### Fixed
- The "Reset sample data" button and the "Source on GitHub" link in the demo bar are 44 px tall targets instead of 21 px. The bar looks the same.
- A database file that failed to open or upgrade stayed open and locked; it is now closed.
- Focus no longer falls back to the page after a dead letter is replayed, a notice is dismissed, "Show more" disappears, the sample replaces the empty state or "Retry" clears the load error.

### Security
- Error responses no longer carry stack traces, SQL or file paths, and an unknown API route no longer returns the default HTML page.

## [1.2.0] - 2026-12-12

### Added
- "Your workspace" in the GitHub Pages build: a data source switch next to the sample demo, which is unchanged. The workspace saves what you import in this browser (IndexedDB, with a versioned schema, revision-checked writes and updates between tabs) and never sends it anywhere. A reminder shows while the selection or planner settings have not been exported, and "Clear workspace" works after a confirmation, including when saved data cannot be read.
- Import a dead-letter file in the workspace: a CSV with `id,type,payload,retry_count,last_error` (optional `created_at` and `aggregate_id`) or a JSON array of events. Problems are reported with the real line number or the JSON path, a minority of bad rows is skipped and listed, a file that is mostly bad or over 5 MB is rejected with a specific message, and importing over a saved workspace states how many events it replaces.
- Group imported events by normalized error, event type or aggregate, with the raw messages shown beside each group, search and an event type filter, select whole groups or single events, and export the selection as a replay list in JSON or CSV, in the same shape the importer reads.
- Error grouping also replaces timestamps and IPv4 addresses, so messages that differ only in those share a group.
- A retry and lease planner: attempt limit, first delay, multiplier, longest delay, jitter (none, full or equal), lease, broker latency, failure rate and batch size give the wait before each retry (shortest, typical and longest), the time to dead-letter, the share dead-lettered, and warnings for a lease shorter than one delivery plus a margin or shorter than the longest single attempt. "Export policy" writes JSON whose `retryPolicy` is a valid body for `POST /api/outbox/retry-policy`. The math is `planRetries` in `shared/retry-planner.ts`, built on `backoffDelayMs` and `retryOutcome`, and `backoffDelayMs` takes an optional multiplier that defaults to the relay's 2.
- Synthetic sample files in `client/src/samples/`: a mixed CSV with quoted JSON payloads, a JSON array and a CSV with bad rows. "Use the sample dead letters" in an empty workspace loads the CSV.
- An offline cache for the Pages build: the built files are cached, the page is fetched from the network first with the cached copy as the fallback, and a new version is offered as "A new version is ready." with a Reload button instead of reloading by itself. The build adds a web app manifest and a content security policy that allows only the site's own files.
- A "Use it with your own data" section in the README.

### Fixed
- A closing quote followed by more text in a CSV field, for example `"abc"def`, is now reported instead of being joined into one value, and a payload that starts with `{` or `[` but is not valid JSON is reported instead of being kept as text.
- Row numbers in dead-letter file errors count lines, so they are right when an earlier quoted field spans several lines, and blank lines no longer shift them.
- A dead-letter id longer than 100 characters is reported when the file is read, since the replay endpoint would refuse it.
- A CSV export of text payloads that look like JSON (for example `123` or `true`), or have spaces at either end, is written so it reads back as the same text.
- A JSON file that is not valid JSON is reported with a short message, with the line when the browser only gives a position, instead of the start of the whole file.

## [1.1.0] - 2026-12-12

### Added
- An "Inspect dead letters" panel: load the dead-letter lane or a JSON or CSV file (`id,type,payload,retry_count,last_error`, or a saved dead-letter events response), see the events grouped by their last error with similar timeouts and ids merged, select the groups to replay and export their ids as JSON or CSV. A file with a problem is rejected with the file name, row and field. Files stay in the browser.
- Replay selected error groups from the inspector in one step: a confirmation states the event and group counts, the ids go to the new `POST /api/outbox/dead-letters/retry` endpoint (up to 500 per request, applied in one SQLite transaction, with the same behavior in the browser demo), and the panel reports how many were replayed and how many were skipped because they were no longer dead-lettered.
- A retry policy in place of the fixed attempt limit and backoff: `GET /api/outbox/retry-policy` reads it and `POST /api/outbox/retry-policy` changes `maxAttempts` (1 to 10), `backoffBaseMs` (100 to 60,000) and `backoffMaxMs` (100 to 600,000, at least the first delay). Later relay cycles use it in both stores and in the browser demo, and `GET /api/stats` reports it as `retryPolicy`. The default stays at three attempts with waits of 2 and 4 seconds.
- The retry policy survives a restart: `POST /api/outbox/retry-policy` saves it in a SQLite `settings` table, and `DELETE /api/outbox/retry-policy` removes the saved policy and returns to the startup policy. `RETRY_MAX_ATTEMPTS`, `RETRY_BACKOFF_BASE_MS` and `RETRY_BACKOFF_MAX_MS` set the startup policy; a value outside its range stops the server with a message naming the variable. A saved row that no longer passes validation is ignored.
- A "Use default policy" button in the fault simulator removes the saved retry policy. In the browser demo it restores the built-in policy.
- A "Retry policy" form in the fault simulator sets the attempt limit, first retry delay and longest delay, reports a rejected policy with the server's reason, and the retry schedule, the "x of N attempts" counts and the dead-letter lane hint follow the saved policy.
- The retry policy form previews the policy being typed before it is applied: the longest outage an event rides out before it is dead-lettered (the sum of the waits), and the share of events dead-lettered and the average attempts per event when half of the deliveries fail. A draft the server would reject shows a hint instead of numbers. The same math is `retryOutcome` in `shared/outbox-logic.ts`.
- The fault simulator sets how many deliveries fail in partial-failure mode: choosing "Partial failures" shows a failure rate field (0 to 100, starting at the broker's current rate, or 50). The retry policy preview uses that rate in place of the fixed half, and its labels name it.
- `GET /api/stats` reports `brokerFailureRatePercent`, the share of deliveries the broker fails now (0 when healthy, 100 in a full outage). The browser demo reports it too.
- The demo page has a description, a theme color, social sharing tags and a favicon.

### Changed
- New visual identity: a sand-colored page with square corners, amber as the only accent, and Schibsted Grotesk, Instrument Sans and Space Mono as fonts.
- The outbox is now four side-by-side lanes (pending, leased, published, dead letter) separated by dashed rules, each with a large row count and its newest rows listed inside, replacing the old table, filter buttons and stats strip.
- The relay cycle button sits at the boundary between the pending and leased lanes, and replay buttons live in the dead-letter lane.
- Delivery success, orders and rejected duplicates moved to a ledger next to the title; orders and consumers share a column beside the fault simulator.

### Fixed
- An event stays leased and retryable until every consumer receipt is stored, so a failed receipt write no longer leaves an event marked published with receipts missing.
- A relay cycle checks that it still holds an event's lease before recording receipts or an outcome, so a late cycle cannot overwrite an event another cycle has reclaimed.
- Consumer receipts are recorded or counted as duplicates in one atomic SQLite statement, which stays correct when relay workers use separate connections.
- Orders, outbox events and consumer receipts use UUID-based IDs instead of clock and random values, and the browser demo no longer reuses seeded receipt IDs.
- In partial-failure mode, a fault-config update that only sends a failure rate now applies it, and resubmitting the mode without a rate keeps the current rate instead of resetting it to 50.
- `POLL_INTERVAL_MS` accepts whole numbers from 100 to 2,147,483,647 and falls back to the default for anything else.
- The orders table and the opened payload block can scroll sideways or vertically on narrow screens; both can now be reached and scrolled with the keyboard, with a visible focus outline.

## [1.0.0] - 2026-10-02

### Added
- Transactional outbox: an order row and its outbox event are written in one SQLite transaction (`node:sqlite`, WAL mode), so neither exists without the other.
- Row-leasing relay: pending events are leased for a configurable time, and a lease that expires without an outcome is picked up again. Delivery is at-least-once.
- Retries with exponential backoff (2 s, then 4 s) and a dead-letter queue after the third failed attempt, with a replay endpoint.
- Consumer inbox keyed by event id and consumer, which counts repeated deliveries and ignores them.
- Fault simulator for the broker (healthy, partial failures, full outage) with adjustable delivery latency.
- Express REST API, plus a React 19 operations console with an outbox table, consumer list, dead-letter queue and fault simulator.
- Per-consumer counts in `GET /api/stats` (`consumers`), and an `availableAt` field on outbox rows that shows when a retry is due.
- Input validation for orders, broker settings, the status filter and the poll options (`batchSize` 1 to 100, `leaseSeconds` 1 to 300); invalid input gets `400` and changes nothing.
- In-browser demo for GitHub Pages: the same relay, backoff and validation code runs against an in-memory store with fixed sample data, with a demo bar and a "Reset sample data" control.
- GitHub Pages workflow, a CI workflow that runs lint, tests, both builds and a Docker build on Node 22 and 24, MIT license, environment variable examples for server and client, and a Dockerfile and Compose file.
- Server and client test suites covering routes, validation, leasing, backoff, dead-lettering, the demo store and the main console flows, all on fake timers.

### Changed
- Redesigned the console: a light paper theme with one amber-brown accent, status shown as a dot plus text, a single stats strip, an outbox table, dense lists for consumers and the dead-letter queue, and the fault simulator as a form column beside its results. Fonts are self-hosted and icons come from Lucide.
- Rewrote the README and the ADRs to describe at-least-once delivery honestly and removed claims the code does not back (exactly-once delivery, performance and guarantee wording).
- The SQLite file now defaults to `data/outbox.db` at the repository root, or `OUTBOXRELAY_DB_PATH`.

### Fixed
- The server looked for the client build relative to the working directory, so inside the Docker image (working directory `/app`) it resolved to `/client/dist` and served no UI.
- `npm start` and the Docker `CMD` pointed at `dist/index.js`, which the build does not produce (the entry point is `dist/server/src/index.js`).
- The consumer inbox endpoint returned raw database column names, so the console never matched a row to a consumer and showed zeros. Counts are now computed from the whole inbox table, not from the last 50 rows.
- Failed events were retried on the very next poll; the documented backoff did not exist.
- The poll endpoint turned any value into a batch size with `parseInt`; it now rejects values that are not whole numbers in range.
- Orders accepted negative quantities and prices, and broker settings and the status filter accepted any value.
- Server errors returned the raw exception message to the client; they are now logged and answered with a generic message.
- The `.gitignore` pattern for the database file did not match `server/data/`, where the server created it when started from the workspace.
- The console used browser alert dialogs for errors and showed an "Active" badge for consumers regardless of their state; errors now appear inline.
