import type {
  OutboxStats,
  OutboxEvent,
  Order,
  CreateOrderPayload,
  ConsumerInboxItem,
  BrokerFaultConfig,
  PollCycleResult,
  RetryBatchResult,
  RetryPolicy,
} from '../../../shared/types.js';

// BASE_URL is '/' normally; the API always lives at the site root, so only the demo build
// (which never calls fetch) runs under a sub-path.
const API_BASE = `${import.meta.env.BASE_URL}api`;

/** application/json and application/problem+json (or any +json type) are read as JSON; anything else is not. */
export function isJsonType(contentType: string | null): boolean {
  return /^application\/(?:[\w.-]+\+)?json\s*(?:;|$)/i.test(contentType ?? '');
}

/** The message of an error response: the `error` field the console has always read, or the problem's `detail`. */
export function errorMessage(body: unknown, fallback: string): string {
  const fields = (body && typeof body === 'object' ? body : {}) as { error?: unknown; detail?: unknown };
  if (typeof fields.error === 'string') return fields.error;
  if (typeof fields.detail === 'string') return fields.detail;
  return fallback;
}

async function request<T>(path: string, init: RequestInit | undefined, label: string): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, init);
  if (!res.ok) {
    // A response that names a non-JSON type (a proxy's HTML page) is not parsed; one that names none still is.
    const type = res.headers?.get('content-type') ?? null;
    const body = type === null || isJsonType(type) ? await res.json().catch(() => null) : null;
    throw new Error(errorMessage(body, `${label}: ${res.statusText || res.status}`));
  }
  const json = await res.json();
  return json.data;
}

const jsonPost = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

export const fetchStats = (): Promise<OutboxStats> => request('/stats', undefined, 'Failed to fetch stats');

export const fetchOrders = (): Promise<Order[]> => request('/orders', undefined, 'Failed to fetch orders');

export const createOrder = (payload: CreateOrderPayload): Promise<{ order: Order; event: OutboxEvent }> =>
  request('/orders', jsonPost(payload), 'Failed to create order');

export function fetchOutboxEvents(statusFilter?: string): Promise<OutboxEvent[]> {
  const query = statusFilter && statusFilter !== 'ALL' ? `?status=${encodeURIComponent(statusFilter)}` : '';
  return request(`/outbox/events${query}`, undefined, 'Failed to fetch outbox events');
}

export const triggerPoll = (): Promise<PollCycleResult> =>
  request('/outbox/poll', jsonPost({ batchSize: 10, leaseSeconds: 5 }), 'Failed to trigger poll');

export async function retryDeadLetter(eventId: string): Promise<void> {
  await request(`/outbox/events/${encodeURIComponent(eventId)}/retry`, { method: 'POST' }, 'Failed to retry event');
}

export const retryDeadLetters = (ids: string[]): Promise<RetryBatchResult> =>
  request('/outbox/dead-letters/retry', jsonPost({ ids }), 'Failed to replay events');

export const updateRetryPolicy = (patch: Partial<RetryPolicy>): Promise<RetryPolicy> =>
  request('/outbox/retry-policy', jsonPost(patch), 'Failed to update retry policy');

export const resetRetryPolicy = (): Promise<RetryPolicy> =>
  request('/outbox/retry-policy', { method: 'DELETE' }, 'Failed to reset retry policy');

export const fetchConsumerInbox = (): Promise<ConsumerInboxItem[]> =>
  request('/consumer/inbox', undefined, 'Failed to fetch consumer inbox');

export const updateBrokerFault = (config: Partial<BrokerFaultConfig>): Promise<BrokerFaultConfig> =>
  request('/broker/fault-config', jsonPost(config), 'Failed to update broker fault');
