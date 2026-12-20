# OutboxRelay

OutboxRelay is a transactional outbox relay. It saves an order and its event in one database transaction, then a poller leases the pending events, hands them to a (simulated) message broker, retries failures with backoff, and moves events that keep failing to a dead-letter queue. A React console sorts the outbox rows into four lanes (pending, leased, published, dead letter) with a button to run a relay cycle at the boundary between the first two, and shows the consumers, an order form and a fault simulator for the broker.

It is meant for developers who want to see how the outbox pattern behaves, including what happens when the broker fails, a lease expires or a consumer sees the same event twice.

[![CI](https://github.com/Taan1el/outboxrelay/actions/workflows/ci.yml/badge.svg)](https://github.com/Taan1el/outboxrelay/actions/workflows/ci.yml)
[![Pages](https://github.com/Taan1el/outboxrelay/actions/workflows/pages.yml/badge.svg)](https://github.com/Taan1el/outboxrelay/actions/workflows/pages.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Live demo:** https://taan1el.github.io/outboxrelay/

The demo runs entirely in your browser. The same relay, backoff and validation code the server uses runs against an in-memory store with fixed sample data, so it works with no backend. In sample mode nothing is persisted; reload or use "Reset sample data" to start over. Choosing **Your workspace** switches to a tool for your own dead-letter files that saves what you import in this browser; see [Use it with your own data](#use-it-with-your-own-data).

## Screenshots

![Four pipeline lanes: pending, leased, published and dead letter](docs/screenshots/01-dashboard.png)

More screenshots: [the dead-letter lane and the lower panels](docs/screenshots/02-consumers-and-dead-letters.png), [the fault simulator with a 30% failure rate and a four-attempt retry policy with its preview](docs/screenshots/03-fault-simulator.png), [the console at phone width](docs/screenshots/04-mobile.png), [the dead-letter inspector with one error group selected and the replay confirmation open](docs/screenshots/05-dead-letter-inspector.png).

## Features

- **Atomic write.** The order row and its outbox row are inserted in one SQLite transaction (`BEGIN IMMEDIATE`); if either insert fails, neither is stored.
- **Unique order identity.** Server-created orders and their outbox events use UUID-based IDs, so concurrent requests do not depend on clock or `Math.random()` values for uniqueness.
- **Row leasing.** A poller sets due rows to `LEASED` with a `leased_until` time. A lease that expires without an outcome makes the row due again.
- **Retries with backoff.** By default a failed delivery is retried after 2 seconds, then 4 seconds, and the third failed attempt moves the event to `DEAD_LETTER`. The attempt limit, first delay and delay cap form a retry policy that can be changed while the relay runs (`POST /api/outbox/retry-policy`). A changed policy is saved in SQLite and survives a restart; the `RETRY_*` environment variables set the policy a server starts with until one is saved.
- **Dead-letter queue.** Dead-lettered events keep their last error and can be replayed, which resets their attempts.
- **Consumer inbox.** Each consumer records `(event id, consumer)` once. SQLite records or counts a repeated delivery in one atomic statement, including when relay workers use separate connections. A repeated delivery is counted and ignored.
  Receipt IDs are opaque: SQLite uses UUIDs, while the browser store allocates sequential IDs without reusing seeded receipt IDs. Existing receipt IDs remain unchanged.
- **Fault simulator.** Switch the broker between healthy, partial failures (you choose the share of deliveries that fail, 50% to start with) and full outage, and set the delivery latency. A retry policy form next to it changes the attempt limit, the first retry delay and the longest delay; the retry schedule text and the attempt counts on every row follow the saved policy, and "Use default policy" drops the saved policy. While you type, the form previews what the policy would do before it is applied: the longest outage an event rides out before it is dead-lettered (the sum of the waits), and the share of events dead-lettered and the average attempts per event at the broker's failure rate (the rate field of partial failures, 50% until you change it).
- **Dead-letter inspector.** Load the dead-letter lane or a JSON or CSV export, see the events grouped by their last error, pick groups and replay them in one step after a confirmation, or export their ids. See [Inspecting dead letters](#inspecting-dead-letters).
- **Your own data in the browser.** The GitHub Pages build can inspect a dead-letter file you import (CSV or JSON), group it by error, event type or aggregate, export a replay list, and plan a retry policy and a lease. It keeps what you import in this browser, works offline once loaded and sends nothing anywhere. See [Use it with your own data](#use-it-with-your-own-data).
- **Browser demo** for GitHub Pages with a demo bar and a reset control.

## Inspecting dead letters

The "Inspect dead letters" panel below the fault simulator helps decide what to replay after an outage. It works the same against the API and in the browser demo.

- **Input:** the current dead-letter lane, or a file you choose. CSV needs the columns `id,type,payload,retry_count,last_error` in any order (quoted fields, CRLF or LF rows; `payload` is read as JSON when it parses). JSON is an array of objects with the same fields, or a saved `GET /api/outbox/events?status=DEAD_LETTER` response, whose `eventType`, `retryCount` and `errorMessage` fields are accepted as well. Files up to 5 MB and 10,000 rows.
- **Checks:** a wrong file is rejected whole, with the file name, the row or item and the field at fault, for example `dead.csv, row 3, retry_count: expected a whole number of 0 or more, found "-1".` Repeated ids are rejected.
- **Grouping:** events are grouped by their last error after durations, sizes, long numbers and identifiers are replaced with `<n>` and `<id>`, so `Broker timeout after 3012 ms` and `Broker timeout after 2990 ms` share a group. Short numbers such as HTTP status codes are kept, so a 503 and a 504 stay apart. The largest group comes first, with its event types and attempt range.
- **Replay:** "Replay selected" asks for a confirmation that states how many events and error groups it will send, then calls `POST /api/outbox/dead-letters/retry` in batches of up to 500 ids. Replayed events go back to pending with their attempts reset and leave the panel; ids that are no longer dead-lettered (already replayed, published, or from another relay's export) are reported as skipped and stay listed.
- **Output:** `dead-letter-replay.json` (an array of event ids) or `dead-letter-replay.csv` (the import columns, so the list can be loaded again) for the selected groups.

Files are read in the browser and never uploaded; only the selected event ids are sent when you replay. Single events can still be replayed from the dead-letter lane or with `POST /api/outbox/events/:id/retry`.

## Use it with your own data

The GitHub Pages build has a second mode next to the sample demo. In the bar under the page title, **Data source** switches between "Sample data" (the demo above, unchanged) and "Your workspace". The workspace is a tool for a dead-letter file you already have. There is no server, account or key, and nothing leaves the page: the files are read in your browser and saved in its IndexedDB.

**What to import.** A CSV with the header `id,type,payload,retry_count,last_error` (columns in any order; `created_at` and `aggregate_id` are optional), or a JSON array of events with those fields, or a saved `GET /api/outbox/events?status=DEAD_LETTER` response (`eventType`, `retryCount`, `errorMessage`, `aggregateId` and `createdAt` are accepted as well). `payload` is read as JSON when it parses. Files up to 5 MB and 10,000 rows. [`client/src/samples/`](client/src/samples/) holds three synthetic files to try: a mixed CSV with quoted JSON payloads, a JSON array and a CSV with five bad rows. "Use the sample dead letters" in an empty workspace loads the first one.

**How it is checked.** Every row is validated, and a problem is reported with its real line number (CSV, counting line breaks inside quoted fields) or JSON path (`$[3].retry_count`), for example `line 14: id already appears at line 3.` A minority of bad rows is skipped and listed, and the rest is imported after you confirm; if half or more of the rows are bad, the file is rejected whole and nothing changes. A file over the size limit is rejected with its size. Importing over a saved workspace says how many events and selections it replaces before anything is saved.

**What you get.**
- **Groups.** Events grouped by normalized error (ids, times, addresses and measured numbers such as `3012 ms` are replaced, so similar messages share a group, and the raw messages are shown beside the group), by event type or by aggregate id. Short numbers such as an HTTP status stay, so a 503 and a 504 are separate groups. Search and filter by event type, or show only the selected events.
- **A replay list.** Select whole groups or single events, then export them as JSON (an array in the import shape) or CSV (the import columns). Both read back into the tool unchanged, so the list can be fed to a script or a replay job of your own; `POST /api/outbox/dead-letters/retry` takes the `id` values.
- **A retry and lease planner.** Set the attempt limit, first retry delay, multiplier, longest delay, jitter (none, full or equal), lease, broker latency, failure rate and batch size. It shows the wait before each retry (shortest, typical and longest), the time to dead-letter, the share of events dead-lettered at the failure rate and the attempts per event, and warns when the lease is shorter than one delivery plus a margin (a quarter of the latency, at least 250 ms) or shorter than the longest single attempt (a whole batch delivered one event after another). The delay and outcome math is the same shared code the relay and both stores use, and a test runs the planner against the SQLite and in-memory stores. "Export policy" writes JSON whose `retryPolicy` is a valid body for `POST /api/outbox/retry-policy`. The relay in this repository doubles the delay and adds no jitter, so other multipliers and jitter are for planning only, and the planner says so.
- **A saved workspace.** The dead letters, their groups view, the selection and the planner settings are saved as you work, kept across reloads, and updated in other tabs of the same browser. A reminder shows while the selection or the planner settings have not been exported. "Clear workspace" removes everything after a confirmation, and also works when the saved data cannot be read.

**What stays on your machine.** Everything. The page makes no requests with your data, and the Pages build carries a content security policy that allows only its own files. Once the page has loaded it works offline, and a new version is offered with a "Reload" button instead of reloading by itself.

**What this is not.** It reads files and does arithmetic. It does not connect to a database or a broker, does not sit in front of live traffic and does not replay anything: the replay list is a file for you to use. The sample demo, the console and the API are unchanged.

## Delivery guarantees

Delivery is **at-least-once**, not exactly-once.

- A committed order always has its outbox row, because both are written in one transaction.
- A row is marked `PUBLISHED` only after the simulated broker accepted it and all simulated consumer receipts were recorded. If a receipt or the publication write fails, the row stays `LEASED`. After lease expiry, another cycle retries delivery; existing receipts are deduplicated and missing receipts are completed.
- A leased row becomes due again when `leased_until` has passed (5 seconds by default, 1 to 300 through the poll endpoint). The next cycle delivers it again. The same happens if a delivery takes longer than the lease.
- Because of that, a consumer can receive an event twice. The consumer inbox ignores the repeat, so the effect of an event is applied once as long as the consumer records the inbox entry and does its own work in one transaction. The simulated consumers here only write the inbox entry.
- Leasing runs in a transaction, so two cycles in one process, or two processes sharing the database file, do not lease the same row at the same time.
- A cycle checks its lease before recording consumer receipts. Publication and failure updates also require the same active lease, so a late cycle cannot overwrite an event reclaimed by another cycle.

## Getting started

### Prerequisites
- Node.js 22.13 or newer (built and tested on Node.js 24.14.1; the server uses `node:sqlite`)
- npm 10 or newer

### Install and run
```bash
git clone https://github.com/Taan1el/outboxrelay.git
cd outboxrelay
npm install
npm run dev
```
This starts the Express server on port 4003 and the Vite dev server on port 5173. Open **http://localhost:5173**. The server creates `data/outbox.db` with two sample orders on first start.

### Environment variables
No variable is required for the defaults above.

| Variable | Used by | Default | Purpose |
|---|---|---|---|
| `PORT` | server | `4003` | Port the Express server listens on. See `server/.env.example`. |
| `OUTBOXRELAY_DB_PATH` | server | `data/outbox.db` at the repository root | SQLite database file. |
| `POLL_INTERVAL_MS` | server | `2500` | Whole milliseconds between automatic relay cycles (100 to 2,147,483,647); invalid values use the default. |
| `RETRY_MAX_ATTEMPTS` | server | `3` | Failed attempts before an event is dead-lettered (1 to 10). |
| `RETRY_BACKOFF_BASE_MS` | server | `2000` | Delay before the first retry in milliseconds (100 to 60,000); it doubles after each failure. |
| `RETRY_BACKOFF_MAX_MS` | server | `60000` | Longest retry delay in milliseconds (100 to 600,000, at least `RETRY_BACKOFF_BASE_MS`). |
| `LOG_LEVEL` | server | `info` (`silent` under test) | pino level: `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. Reads of the API are logged at `debug`. |
| `TRUST_PROXY` | server | off | Number of reverse proxies in front of the server (0 to 32), used for the client address behind the rate limits. `true` is not accepted. |
| `CORS_ORIGINS` | server | none | Comma-separated origins allowed to call the API from another site, for example `https://app.example.com`. Without it the API sends no CORS headers. `*`, `null` and paths are refused at startup. |
| `RATE_LIMIT_WINDOW_MS` | server | `60000` | Length of the rate limit window (at least 1000). |
| `RATE_LIMIT_EXPENSIVE_MAX` | server | `30` | Requests per window and client address for `POST /api/outbox/poll` and `POST /api/outbox/dead-letters/retry`; `0` turns the limit off. |
| `RATE_LIMIT_WRITE_MAX` | server | `120` | Requests per window and client address for the other routes that change data; `0` turns the limit off. |
| `VITE_API_TARGET` | client (dev only) | `http://localhost:4003` | Where the Vite dev server proxies `/api`. See `client/.env.example`. |

The three `RETRY_*` variables are the starting policy. A policy saved through the API or the console takes precedence over them after a restart, until it is removed with `DELETE /api/outbox/retry-policy`. A `RETRY_*` value outside its range stops the server at startup with a message that names the variable.

The server does not load `.env` files itself; export the variables or start Node with `--env-file`. A bad `TRUST_PROXY`, `CORS_ORIGINS` or `RATE_LIMIT_*` value stops the server at startup with a message that names it.

### Health, logs and shutdown
- `GET /livez` answers 200 without touching the database. `GET /readyz` pings the database and answers 503 while the server is shutting down or the database cannot be read. `GET /api/health` is unchanged. The container health check uses `/livez`.
- Logs are one JSON object per line on stdout (pino). Every request has an id: a plain `X-Request-Id` from the caller is kept, otherwise one is created, and it is returned in the `X-Request-Id` header and in error bodies as `instance`. Authorization headers, cookies and fields named password, token or secret are redacted, and request headers and bodies are not logged.
- On `SIGTERM` or `SIGINT` the server stops reporting ready, stops accepting connections, closes idle keep-alive connections, waits for requests in flight, stops the relay timer and closes the database. After 10 seconds it closes what is left and exits with code 1; a clean stop exits with 0.

### Scripts
| Script | What it does |
|---|---|
| `npm run dev` | Server and Vite dev server together |
| `npm run lint` | Type-checks server and client (`tsc --noEmit`) |
| `npm test` | Server tests, then client tests |
| `npm run build` | Compiles the server to `server/dist` and builds the client to `client/dist` |
| `npm run build:pages` | Builds the client in demo mode with base path `/outboxrelay/`, with the offline cache and the content security policy |
| `npm start --workspace=server` | Runs the compiled server (after `npm run build`); it also serves `client/dist` |

## How it works

```
POST /api/orders
  BEGIN IMMEDIATE
    INSERT orders
    INSERT outbox_events (status PENDING)
  COMMIT

relay cycle (every 2.5 s, or POST /api/outbox/poll)
  lease due rows        PENDING and due, or LEASED with an expired lease
  for each row
    broker accepts   -> PUBLISHED, one consumer_inbox row per consumer
    broker fails     -> retry_count + 1
                          below maxAttempts: PENDING, available_at = now + backoff
                          at maxAttempts:    DEAD_LETTER

backoff for retry n = min(backoffMaxMs, backoffBaseMs * 2^(n - 1))
default policy: maxAttempts 3, backoffBaseMs 2000, backoffMaxMs 60000 (waits of 2 s, 4 s)
```

A policy change applies from each event's next failure: events already waiting keep the retry time they were given, and a pending event whose attempts already reach a lowered limit is dead-lettered on its next failure.

Decisions are written up in [`docs/adr/`](docs/adr/): [ADR-001 transactional outbox](docs/adr/001-transactional-outbox-dual-write-atomicity.md), [ADR-002 row leasing and backoff](docs/adr/002-row-leasing-poller-and-exponential-backoff.md), [ADR-003 consumer inbox and dead-letter queue](docs/adr/003-idempotent-consumer-inbox-and-dead-letter-triage.md).

### Project layout
```
shared/    logic used by both the server and the browser demo
             types.ts, outbox-logic.ts (backoff, validation, leasing rules),
             relay.ts (one relay cycle), in-memory-outbox.ts, demo-seed.ts,
             retry-planner.ts (retry schedule, dead-letter share and lease checks)
server/    Express API and SQLite store
  src/db, src/services, src/controllers, src/routes, src/lib
  test/    route, validation, store and parity tests
client/    React 19 console (Vite)
  src/components, src/services (api.ts, demoApi.ts, index.ts), src/styles, src/test
  src/utils  formatting and the dead-letter file reader and grouping (deadLetters.ts)
  src/local  Pages-only: workspace storage, offline cache, update notice
  src/samples  synthetic dead-letter files
docs/      ADRs and screenshots
```

The in-memory store used by the demo and the SQLite store are checked against each other in `server/test/store.test.ts`: the same operations must leave both in the same state.

## API reference

Successful responses are `{ "success": true, "data": ... }`. Errors are `application/problem+json` (RFC 9457) with `type`, `title`, `status`, `detail` and `instance` (the request id), and they keep `"success": false` and `"error": "..."`, so clients that read `error` keep working. Invalid input returns `400` and changes nothing; unexpected errors return `500` with a generic message and no stack trace, SQL or file path (the details go to the log).

- Bodies must be JSON (`415` otherwise) and at most 64 KB (`413`). Unknown fields in a request body and unknown query parameters are rejected with `400`.
- `POST /api/outbox/poll` and `POST /api/outbox/dead-letters/retry` are rate limited more tightly than the other writes. Over the limit the answer is `429` with a `Retry-After` header in seconds.
- API responses carry `Cache-Control: no-store`, and every response carries `X-Content-Type-Options`, `Strict-Transport-Security`, `Referrer-Policy`, `Permissions-Policy` and `Cross-Origin-Opener-Policy`. The server's own HTML uses the same content security policy as the Pages build.
- `POST /api/orders` accepts an optional `Idempotency-Key` header (1 to 255 visible characters, no spaces). Sending the same key with the same order within 24 hours returns the first response again (`Idempotent-Replayed: true`) and writes nothing; the same key with a different order returns `422`. Requests run one at a time in the server process, so there is no in-flight state and no `409`. Keys are saved in SQLite with the order.
- `GET /api/outbox/retry-policy` and the changes to it return a strong `ETag`. `POST` and `DELETE` on the policy take an optional `If-Match`; when it does not match the current policy the answer is `412` and nothing changes. Without the header the last write wins, as before.

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/health` | Status, order count, pending count, success rate, broker mode |
| `GET` | `/api/stats` | Event counts by status, order count, consumer counts (`consumers`), success rate, broker mode, broker failure rate (`brokerFailureRatePercent`), retry policy (`retryPolicy`) |
| `GET` | `/api/orders` | The 50 most recent orders |
| `POST` | `/api/orders` | Save an order and its outbox event |
| `GET` | `/api/outbox/events` | The 100 most recent outbox rows; optional `?status=PENDING`, `LEASED`, `PUBLISHED`, `DEAD_LETTER` or `ALL` |
| `POST` | `/api/outbox/poll` | Run one relay cycle |
| `POST` | `/api/outbox/events/:id/retry` | Replay a dead-lettered event (`404` if it is not dead-lettered) |
| `POST` | `/api/outbox/dead-letters/retry` | Replay a batch of dead-lettered events in one transaction; returns `{ retried, skipped }` |
| `GET` | `/api/outbox/retry-policy` | The current retry policy: `{ maxAttempts, backoffBaseMs, backoffMaxMs }` |
| `POST` | `/api/outbox/retry-policy` | Change the retry policy for later failures and save it; returns the full policy |
| `DELETE` | `/api/outbox/retry-policy` | Remove the saved policy and go back to the startup policy (environment or built in); returns it |
| `GET` | `/api/consumer/inbox` | The 50 most recent consumer inbox entries |
| `POST` | `/api/broker/fault-config` | Set the simulated broker state |

Request bodies:

- `POST /api/orders`: `{ "customerId": "cust_1", "items": [{ "name": "Pack", "quantity": 2, "unitPriceEur": 12.5 }], "currency": "EUR" }`. `customerId` has at most 100 characters, `items` 1 to 50 entries, `name` at most 200 characters, `quantity` is an integer from 1 to 1000, `unitPriceEur` a number from 0 to 1,000,000, `currency` an optional three-letter uppercase code. Other fields on the order are rejected; extra fields on an item are dropped.
- `POST /api/outbox/poll`: optional `batchSize` (integer 1 to 100, default 10) and `leaseSeconds` (integer 1 to 300, default 5).
- `POST /api/outbox/dead-letters/retry`: `{ "ids": ["evt_1", "evt_2"] }`, 1 to 500 non-empty ids of up to 100 characters; repeated ids count once. The response lists the ids reset to pending under `retried` and the ids that were missing or not dead-lettered under `skipped`, in request order.
- `POST /api/outbox/retry-policy`: any of `maxAttempts` (integer 1 to 10), `backoffBaseMs` (integer 100 to 60,000) and `backoffMaxMs` (integer 100 to 600,000); at least one is required, other fields are rejected, and after merging with the current policy `backoffMaxMs` must be at least `backoffBaseMs`. Omitted fields keep their value. A rejected policy is neither applied nor saved. The browser demo follows the same rules and keeps its policy until the sample data is reset.
- `POST /api/broker/fault-config`: optional `mode` (`HEALTHY`, `PARTIAL_FAILURES`, `FULL_OUTAGE`), `failureRatePercent` (0 to 100) and `simulatedLatencyMs` (0 to 5000). In partial-failure mode, a rate-only patch changes the delivery failure probability; omitted rates retain their current value, including when resubmitting the same mode. Entering partial-failure mode from another mode defaults to 50 unless a rate is supplied. Healthy and full-outage modes always use 0 and 100 respectively, regardless of a supplied rate. Omitted latency is preserved. The browser demo follows the same rules.

The API has no authentication.

## Testing

```bash
npm test
```

- **Server** (Vitest and Supertest): routes and validation, transaction rollback, leasing and lease expiry, backoff timing, the retry policy (the outcome math behind the preview, validation, custom schedules and attempt limits applied by later relay cycles), dead-lettering and replay (single and batch, with request validation), the consumer inbox, a migration from a database without `available_at`, the background poller, path resolution, parity between the SQLite and in-memory stores, and the retry planner against both stores (the waits and the dead-letter point it plans are the ones they run, and a lease shorter than the planned longest attempt loses the lease of the last event in a batch).
- **Client** (Vitest and React Testing Library): the tally, the four lanes with their row counts, the show-all toggle, the dead-letter replay, the order form, the fault simulator, its failure rate field and its retry policy form (saved policy, new schedule, rejected policy, the preview while typing and at a chosen failure rate), error handling, the refresh timer, the browser demo API, the demo bar, and the dead-letter inspector (CSV and JSON parsing with its error messages, error grouping, replay list export, the delayed release of the download URL, and batch replay with its confirmation, skipped ids and failure message).
- **Hardening** (Supertest): security headers and the content security policy, problem+json errors and a generic 500, body size and content type, strict request shapes, rate limits and proxy settings, CORS, `/livez` and `/readyz`, the shutdown handler, JSON logs with redaction and request ids, the SQLite settings and a schema upgrade from a file made before versions existed, `Idempotency-Key`, and `ETag` with `If-Match`. On the client: error summaries that take focus, focus after a row or button goes away, a full or blocked browser store, and the request for persistent storage.
- **Your workspace** (Vitest, React Testing Library, fake-indexeddb): the file reader (quotes, embedded commas and line breaks, byte order mark, CRLF, real line numbers, skipping and rejecting bad rows, the size limit), error normalization, grouping and search, the replay list round trip, the retry and lease planner math pinned for one policy and its lease warnings, workspace storage (revision checks, other tabs, damaged data), the import and clear confirmations, the offline cache, the update notice, and the content security policy in the built page.
- **Accessibility** (axe-core through vitest-axe): the suite includes automated accessibility checks for the lanes, the orders and consumers panels, the fault simulator, an opened row detail, the dead-letter inspector with groups loaded, and the workspace screens (empty, import report, groups, planner with warnings), using the WCAG 2 A and AA rules. jsdom cannot compute colors, so color contrast is checked outside jsdom.

Tests that depend on time use fake timers; the few that wait for storage or another tab poll for the result instead of sleeping.

## Deployment

### Docker
```bash
docker compose up --build
```
The image builds the server and the client, runs as the unprivileged `node` user and serves both on **http://localhost:4003**. The database lives in `/app/data`, which Compose mounts as a named volume. The image has a health check on `/livez`. CI builds the image, runs it, checks `/livez`, `/readyz`, the headers and the user, then stops it with `docker stop` and checks that it exits with code 0.

### GitHub Pages
`.github/workflows/pages.yml` builds the demo with `npm run build:pages` and deploys it with GitHub Pages when the repository is public. The base path is `/outboxrelay/`. The build adds a web app manifest, a service worker that caches the built files for offline use (the page itself is fetched from the network first), and a content security policy that allows only the site's own files.

## Design notes and limitations

- The broker and the three consumers (`consumer-notifications`, `consumer-inventory`, `consumer-analytics`) are simulated inside the server process. There is no connection to Kafka, RabbitMQ or any other real broker.
- SQLite is a single file. The outbox here suits one node; it is not a distributed outbox, and a shared file on a network filesystem is not supported.
- Leases and backoff use the wall clock, so a large clock change on the host shifts them.
- Events whose retries are exhausted wait in the dead-letter queue until someone replays them.
- The retry policy preview counts each failed attempt as independent, which fits scattered timeouts. An outage fails attempts together; the "longest outage" figure covers that case. Its waits are lower bounds, because a retry runs on the first relay cycle after its delay.
- The broker fault settings live in server memory and go back to healthy when the server restarts; the retry policy is saved in the `settings` table. One policy applies to every event; with a single event type there is nothing to vary it by yet.
- Consumer inbox rows and published outbox rows are never pruned.
- The console polls the API every 2.5 seconds; it does not use push updates.
- No performance figures are claimed. The project has not been benchmarked.
- The interface follows a plain, light design: one amber-brown accent, status shown as a dot plus a label, self-hosted fonts, no gradients or shadows.

## Roadmap

- A real broker adapter behind the same relay interface.
- Pruning for published rows and consumer inbox entries.
- Authentication for the API.
- Metrics for cycle duration and queue age.
- One retry policy per event type once there is more than one event type.

## License

MIT. See [LICENSE](LICENSE).
