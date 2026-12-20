import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { IDEMPOTENCY_TTL_MS, OutboxDatabase } from '../src/db/database.js';
import { buildOrderWithEvent } from '../../shared/outbox-logic.js';

const LATEST_VERSION = 3;

describe('SQLite connection settings and schema versions', () => {
  let dir: string;
  let file: string;
  const open: OutboxDatabase[] = [];
  const track = (db: OutboxDatabase) => { open.push(db); return db; };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outboxrelay-schema-'));
    file = path.join(dir, 'outbox.db');
  });
  afterEach(() => {
    while (open.length) open.pop()?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('sets WAL, synchronous NORMAL, a 5 second busy timeout and foreign keys on every connection', () => {
    const first = track(new OutboxDatabase(file));
    const second = track(new OutboxDatabase(file));
    for (const db of [first, second]) {
      expect(db.connectionSettings()).toEqual({ journalMode: 'wal', synchronous: 1, busyTimeoutMs: 5000, foreignKeys: true });
    }
  });

  it('stamps a new database with the latest schema version and keeps it on reopen', () => {
    track(new OutboxDatabase(file)).close();
    open.length = 0;
    const again = track(new OutboxDatabase(file));
    expect(again.schemaVersion()).toBe(LATEST_VERSION);
    expect(again.getOrders()).toHaveLength(2);
  });

  it('upgrades a database that was made before versions existed and keeps its rows', () => {
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE orders (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, items_count INTEGER NOT NULL, total_eur REAL NOT NULL,
        currency TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE outbox_events (id TEXT PRIMARY KEY, aggregate_type TEXT NOT NULL, aggregate_id TEXT NOT NULL,
        event_type TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL, retry_count INTEGER NOT NULL DEFAULT 0,
        leased_until INTEGER, created_at TEXT NOT NULL, published_at TEXT, error_message TEXT);
      INSERT INTO orders VALUES ('ord_old', 'cust_old', 1, 9.5, 'EUR', 'CONFIRMED', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload_json, status, retry_count, created_at)
        VALUES ('evt_old', 'Order', 'ord_old', 'ORDER_CONFIRMED', '{}', 'DEAD_LETTER', 3, '2026-01-01T00:00:00.000Z');
    `);
    expect((old.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(0);
    old.close();

    const db = track(new OutboxDatabase(file));
    expect(db.schemaVersion()).toBe(LATEST_VERSION);
    expect(db.getOrders().map((order) => order.id)).toEqual(['ord_old']);
    expect(db.getOutboxEvents()[0]).toMatchObject({ id: 'evt_old', status: 'DEAD_LETTER', retryCount: 3, availableAt: null });
    expect(db.findIdempotencyKey('anything')).toBeNull();
  });

  it('upgrades from version 2 by adding only the idempotency table', () => {
    track(new OutboxDatabase(file)).close();
    open.length = 0;
    const raw = new DatabaseSync(file);
    raw.exec('DROP TABLE idempotency_keys; PRAGMA user_version = 2;');
    raw.close();
    const db = track(new OutboxDatabase(file));
    expect(db.schemaVersion()).toBe(LATEST_VERSION);
    expect(db.getOrders()).toHaveLength(2);
    expect(db.findIdempotencyKey('k')).toBeNull();
  });

  it('refuses a database written by a newer version instead of changing it', () => {
    track(new OutboxDatabase(file)).close();
    open.length = 0;
    const raw = new DatabaseSync(file);
    raw.exec(`PRAGMA user_version = ${LATEST_VERSION + 1};`);
    raw.close();
    expect(() => new OutboxDatabase(file)).toThrow(/newer OutboxRelay/);
    const check = new DatabaseSync(file);
    expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(LATEST_VERSION + 1);
    check.close();
  });
});

describe('idempotency keys in the database', () => {
  const payload = { customerId: 'cust_key', items: [{ name: 'Pack', quantity: 1, unitPriceEur: 5 }] };
  let db: OutboxDatabase;
  beforeEach(() => { db = new OutboxDatabase(':memory:'); });
  afterEach(() => { db.close(); });

  it('saves the key with the order, so both exist or neither does', () => {
    const made = buildOrderWithEvent(payload, { orderId: 'ord_k1', eventId: 'evt_k1' }, new Date());
    db.createOrderWithOutboxEvent(made.order, made.event, { key: 'key-1', fingerprint: 'f1', responseJson: JSON.stringify(made) });
    expect(db.findIdempotencyKey('key-1')).toMatchObject({ fingerprint: 'f1' });

    // The event id is already used, so the second write fails and must not keep its key.
    const clash = buildOrderWithEvent(payload, { orderId: 'ord_k2', eventId: 'evt_k1' }, new Date());
    expect(() => db.createOrderWithOutboxEvent(clash.order, clash.event, { key: 'key-2', fingerprint: 'f2', responseJson: '{}' })).toThrow();
    expect(db.findIdempotencyKey('key-2')).toBeNull();
    expect(db.getOrders().some((order) => order.id === 'ord_k2')).toBe(false);
  });

  it('forgets a key after 24 hours and lets it be used again', () => {
    const made = buildOrderWithEvent(payload, { orderId: 'ord_k3', eventId: 'evt_k3' }, new Date());
    const realNow = Date.now;
    try {
      db.createOrderWithOutboxEvent(made.order, made.event, { key: 'old-key', fingerprint: 'f', responseJson: '{}' });
      Date.now = () => realNow() + IDEMPOTENCY_TTL_MS + 1000;
      expect(db.findIdempotencyKey('old-key')).toBeNull();
      const again = buildOrderWithEvent(payload, { orderId: 'ord_k4', eventId: 'evt_k4' }, new Date());
      db.createOrderWithOutboxEvent(again.order, again.event, { key: 'old-key', fingerprint: 'g', responseJson: '{}' });
      expect(db.findIdempotencyKey('old-key')).toMatchObject({ fingerprint: 'g' });
    } finally {
      Date.now = realNow;
    }
  });
});
