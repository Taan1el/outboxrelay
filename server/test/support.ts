import { OutboxDatabase } from '../src/db/database.js';
import { OutboxService } from '../src/services/outbox.service.js';
import { createApp, type AppOptions } from '../src/app.js';

export const goodOrder = { customerId: 'cust_api', items: [{ name: 'Pack', quantity: 2, unitPriceEur: 12.5 }] };

/** An app on an in-memory database with no background poller, no broker latency and no rate limit unless asked for. */
export function testApp(options: AppOptions = {}) {
  const db = new OutboxDatabase(':memory:');
  const service = new OutboxService(db, false);
  service.setBrokerFaultConfig({ simulatedLatencyMs: 0 });
  const created = createApp(service, { rateLimits: { windowMs: 60_000, expensiveMax: 0, writeMax: 0 }, ...options });
  return { ...created, db, service, close: () => { try { db.close(); } catch { /* already closed */ } } };
}
