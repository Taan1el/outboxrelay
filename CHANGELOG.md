# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Fixed
- An event stays leased and retryable until every consumer receipt is stored, so a failed receipt write no longer leaves an event marked published with receipts missing.
- A relay cycle checks that it still holds an event's lease before recording receipts or an outcome, so a late cycle cannot overwrite an event another cycle has reclaimed.
- Consumer receipts are recorded or counted as duplicates in one atomic SQLite statement, which stays correct when relay workers use separate connections.
- Orders, outbox events and consumer receipts use UUID-based IDs instead of clock and random values, and the browser demo no longer reuses seeded receipt IDs.
- In partial-failure mode, a fault-config update that only sends a failure rate now applies it, and resubmitting the mode without a rate keeps the current rate instead of resetting it to 50.
- `POLL_INTERVAL_MS` accepts whole numbers from 100 to 2,147,483,647 and falls back to the default for anything else.
- The orders table and the opened payload block can scroll sideways or vertically on narrow screens; both can now be reached and scrolled with the keyboard, with a visible focus outline.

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
- A test that checks every scrollable container is a labelled, focusable region.
- Automated accessibility checks for the four lanes, the orders and consumers panels, the fault simulator and an opened row detail, run with axe-core against the WCAG 2 A and AA rules. They found no violations, so no product code changed. Color contrast is checked outside the test suite because jsdom cannot compute colors.

### Changed
- New visual identity: a sand-colored page with square corners, amber as the only accent, and Schibsted Grotesk, Instrument Sans and Space Mono as fonts.
- The outbox is now four side-by-side lanes (pending, leased, published, dead letter) separated by dashed rules, each with a large row count and its newest rows listed inside, replacing the old table, filter buttons and stats strip.
- The relay cycle button sits at the boundary between the pending and leased lanes, and replay buttons live in the dead-letter lane.
- Delivery success, orders and rejected duplicates moved to a ledger next to the title; orders and consumers share a column beside the fault simulator.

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
