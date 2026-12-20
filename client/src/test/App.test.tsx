import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../App.js';
import type { OutboxStats, Order, OutboxEvent, PollCycleResult } from '../../../shared/types.js';

const NOW = new Date('2026-03-01T10:00:00.000Z').getTime();

const mockStats: OutboxStats = {
  totalEvents: 120,
  pendingEvents: 2,
  leasedEvents: 1,
  publishedEvents: 115,
  deadLetterEvents: 2,
  totalOrders: 120,
  consumerProcessed: 345,
  consumerDuplicatesRejected: 14,
  deliverySuccessRate: 98.3,
  consumers: [
    { consumerId: 'consumer-notifications', processed: 115, duplicatesRejected: 0, lastProcessedAt: '2026-03-01T09:59:00.000Z' },
    { consumerId: 'consumer-inventory', processed: 115, duplicatesRejected: 14, lastProcessedAt: '2026-03-01T09:59:01.000Z' },
    { consumerId: 'consumer-analytics', processed: 0, duplicatesRejected: 0, lastProcessedAt: null },
  ],
  brokerMode: 'HEALTHY',
  brokerFailureRatePercent: 0,
  retryPolicy: { maxAttempts: 3, backoffBaseMs: 2000, backoffMaxMs: 60000 },
};

const mockOrders: Order[] = [
  {
    id: 'ord_mock_1',
    customerId: 'cust_tartu_jaanus',
    itemsCount: 1,
    totalEur: 499,
    currency: 'EUR',
    status: 'CONFIRMED',
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
  },
];

const base = {
  aggregateType: 'Order',
  eventType: 'ORDER_CONFIRMED',
  leasedUntil: null,
  availableAt: null,
  createdAt: new Date(NOW).toISOString(),
  publishedAt: null,
  errorMessage: null,
};

const mockEvents: OutboxEvent[] = [
  { ...base, id: 'evt_pub', aggregateId: 'ord_a', payload: { totalEur: 499 }, status: 'PUBLISHED', retryCount: 0, publishedAt: new Date(NOW).toISOString() },
  { ...base, id: 'evt_dead', aggregateId: 'ord_b', payload: { totalEur: 250 }, status: 'DEAD_LETTER', retryCount: 3, errorMessage: 'Connection refused' },
  { ...base, id: 'evt_retry', aggregateId: 'ord_c', payload: {}, status: 'PENDING', retryCount: 1, availableAt: NOW + 2000, errorMessage: 'Timeout' },
];

const cycle: PollCycleResult = { leasedCount: 3, dispatchedCount: 2, failedCount: 1, deadLetterCount: 0, durationMs: 41.5 };

type Call = { url: string; method: string; body: unknown };
let calls: Call[];
let failStats = false;
let failPoll = false;
let policyError: string | null = null;

function installFetch() {
  calls = [];
  global.fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const ok = (data: unknown) => ({ ok: true, json: async () => ({ success: true, data }) });
    if (url.endsWith('/stats')) {
      return failStats ? { ok: false, statusText: 'Server Error', json: async () => ({ error: 'database is locked' }) } : ok({ ...mockStats });
    }
    if (url.endsWith('/outbox/poll')) {
      return failPoll ? { ok: false, statusText: 'Bad Request', json: async () => ({ error: 'batchSize must be an integer' }) } : ok(cycle);
    }
    if (url.endsWith('/outbox/retry-policy') && method === 'POST') {
      if (policyError) return { ok: false, statusText: 'Bad Request', json: async () => ({ success: false, error: policyError }) };
      const body = JSON.parse(String(init!.body));
      mockStats.retryPolicy = { ...mockStats.retryPolicy, ...body };
      return ok(mockStats.retryPolicy);
    }
    if (url.endsWith('/outbox/retry-policy') && method === 'DELETE') {
      mockStats.retryPolicy = { maxAttempts: 3, backoffBaseMs: 2000, backoffMaxMs: 60000 };
      return ok(mockStats.retryPolicy);
    }
    if (url.includes('/outbox/events?status=DEAD_LETTER')) return ok(mockEvents.filter((e) => e.status === 'DEAD_LETTER'));
    if (url.includes('/retry')) return { ok: true, json: async () => ({ success: true }) };
    if (url.includes('/outbox/events')) return ok(mockEvents);
    if (url.endsWith('/orders') && method === 'POST') {
      return ok({ order: { ...mockOrders[0], id: 'ord_new', totalEur: 998 }, event: { ...mockEvents[2], id: 'evt_new', status: 'PENDING' } });
    }
    if (url.endsWith('/orders')) return ok(mockOrders);
    return ok({});
  });
}

const calledWith = (method: string, fragment: string) => calls.filter((c) => c.method === method && c.url.includes(fragment));

describe('OutboxRelay operations console', () => {
  beforeEach(() => {
    failStats = false;
    failPoll = false;
    policyError = null;
    mockStats.retryPolicy = { maxAttempts: 3, backoffBaseMs: 2000, backoffMaxMs: 60000 };
    mockStats.brokerMode = 'HEALTHY';
    mockStats.brokerFailureRatePercent = 0;
    installFetch();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shows the product name, broker state and the tally', async () => {
    render(<App />);
    expect(screen.getByRole('heading', { level: 1, name: 'OutboxRelay' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('98.3%')).toBeInTheDocument());
    expect(screen.getByText('115 published, 2 dead-lettered')).toBeInTheDocument();
    expect(screen.getByText('120 outbox rows')).toBeInTheDocument();
    expect(screen.getByText('345 deliveries')).toBeInTheDocument();
    expect(screen.getByText(/Broker healthy/)).toBeInTheDocument();
    expect(screen.getByRole('meter', { name: 'Delivery success' })).toHaveAttribute('aria-valuenow', '98.3');
  });

  it('sorts outbox rows into four lanes with counts and the next retry time', async () => {
    render(<App />);
    const pending = (await screen.findByRole('heading', { name: 'Pending' })).closest('section')!;
    expect(within(pending).getByText('evt_retry')).toBeInTheDocument();
    expect(within(pending).getByText(/^retry at \d\d:\d\d:\d\d$/)).toBeInTheDocument();
    expect(within(pending).getByText(/^1 of 3 attempts, created/)).toBeInTheDocument();
    const published = screen.getByRole('heading', { name: 'Published' }).closest('section')!;
    expect(within(published).getByText('evt_pub')).toBeInTheDocument();
    const leased = screen.getByRole('heading', { name: 'Leased' }).closest('section')!;
    expect(within(leased).getByText('Nothing is leased.')).toBeInTheDocument();
    expect(within(leased).getByText('0 rows')).toBeInTheDocument();
    expect(within(pending).getByText('1 row')).toBeInTheDocument();
  });

  it('expands a row to show its payload and last error', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('button', { name: 'Show payload for evt_dead' });
    await user.click(screen.getByRole('button', { name: 'Show payload for evt_dead' }));
    expect(screen.getByText('Last error: Connection refused')).toBeInTheDocument();
    expect(screen.getByText(/"totalEur": 250/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Hide payload for evt_dead' }));
    expect(screen.queryByText(/"totalEur": 250/)).not.toBeInTheDocument();
  });

  it('shows consumers, including one with no deliveries', async () => {
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'Consumers' })).closest('section')!;
    expect(within(section).getByText('consumer-inventory')).toBeInTheDocument();
    expect(within(section).getByText(/^14 duplicates rejected, last delivery [0-9]{2}:[0-9]{2}:[0-9]{2}$/)).toBeInTheDocument();
    expect(within(section).getByText('0 duplicates rejected, no deliveries yet')).toBeInTheDocument();
    expect(within(section).getAllByText("115 events")).toHaveLength(2);
  });

  it('replays a dead-lettered event through the retry endpoint', async () => {
    const user = userEvent.setup();
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'Dead letter' })).closest('section')!;
    expect(await within(section).findByText('Connection refused')).toBeInTheDocument();
    await user.click(within(section).getByRole('button', { name: /Replay/ }));
    await waitFor(() => expect(calledWith('POST', '/outbox/events/evt_dead/retry')).toHaveLength(1));
  });

  it('runs a relay cycle and prints its result', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('98.3%');
    await user.click(screen.getByRole('button', { name: 'Run relay cycle' }));
    const results = (await screen.findByRole('heading', { name: 'Last relay cycle' })).parentElement!;
    await waitFor(() => expect(within(results).getByText('41.5 ms')).toBeInTheDocument());
    expect(calledWith('POST', '/outbox/poll')[0].body).toEqual({ batchSize: 10, leaseSeconds: 5 });
    expect(within(results).getByText('Dead-lettered')).toBeInTheDocument();
  });

  it('reports a failed relay cycle with the server message', async () => {
    failPoll = true;
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('98.3%');
    await user.click(screen.getByRole('button', { name: 'Run relay cycle' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Relay cycle failed: batchSize must be an integer');
    expect(screen.getByRole('button', { name: 'Run relay cycle' })).toBeEnabled();
  });

  it('saves an order with the chosen product and quantity', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('98.3%');
    await user.selectOptions(screen.getByLabelText('Product'), 'node');
    const quantity = screen.getByLabelText('Quantity');
    await user.clear(quantity);
    await user.type(quantity, '2');
    await user.click(screen.getByRole('button', { name: 'Save order and event' }));
    await waitFor(() => expect(calledWith('POST', '/orders')).toHaveLength(1));
    expect(calledWith('POST', '/orders')[0].body).toEqual({
      customerId: 'cust_tallinn_katrin',
      items: [{ name: 'Broker node', quantity: 2, unitPriceEur: 850 }],
      currency: 'EUR',
    });
    expect(await screen.findByText(/Saved ord_new \(EUR 998\.00\) with outbox row evt_new/)).toBeInTheDocument();
  });

  it('applies broker settings', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('98.3%');
    await user.click(screen.getByRole('radio', { name: /Full outage/ }));
    await user.click(screen.getByRole('button', { name: 'Apply broker settings' }));
    await waitFor(() => expect(calledWith('POST', '/broker/fault-config')).toHaveLength(1));
    expect(calledWith('POST', '/broker/fault-config')[0].body).toEqual({ mode: 'FULL_OUTAGE', simulatedLatencyMs: 30 });
    expect(await screen.findByText('Broker set to full outage.')).toBeInTheDocument();
  });

  it('sets the failure rate for partial failures and feeds it to the retry preview', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('98.3%');
    expect(screen.queryByLabelText(/Failure rate/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: /Partial failures/ }));
    const rate = screen.getByLabelText('Failure rate (% of deliveries)');
    expect(rate).toHaveValue(50);

    await user.clear(rate);
    await user.type(rate, '25');
    const preview = screen.getByRole('heading', { name: 'What this policy does' }).parentElement!;
    const value = (term: string) => within(preview).getByText(term).nextElementSibling;
    // Three attempts at a 25% failure rate: 0.25^3 = 1.5625% dead-lettered, 1 + 0.25 + 0.0625 attempts.
    expect(value('Dead-lettered when 25% of deliveries fail')).toHaveTextContent('1.6%');
    expect(value('Attempts per event when 25% fail')).toHaveTextContent('1.31');

    await user.click(screen.getByRole('button', { name: 'Apply broker settings' }));
    await waitFor(() => expect(calledWith('POST', '/broker/fault-config')).toHaveLength(1));
    expect(calledWith('POST', '/broker/fault-config')[0].body).toEqual({ mode: 'PARTIAL_FAILURES', simulatedLatencyMs: 30, failureRatePercent: 25 });
    expect(await screen.findByText('Broker set to partial failures: 25% of deliveries fail.')).toBeInTheDocument();
  });

  it('does not send a failure rate that is empty or above 100', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('98.3%');
    await user.click(screen.getByRole('radio', { name: /Partial failures/ }));
    const rate = screen.getByLabelText('Failure rate (% of deliveries)');
    const preview = screen.getByRole('heading', { name: 'What this policy does' }).parentElement!;

    await user.clear(rate);
    expect(within(preview).getByText('Enter a failure rate from 0 to 100 to see what this policy does.')).toBeInTheDocument();
    await user.type(rate, '101');
    expect(within(preview).getByText('Enter a failure rate from 0 to 100 to see what this policy does.')).toBeInTheDocument();
    fireEvent.submit(rate.closest('form')!);
    // The summary takes focus and links to the field; the same words sit beside the field.
    const summary = await screen.findByRole('group', { name: 'There is a problem' });
    await waitFor(() => expect(summary).toHaveFocus());
    const message = 'Failure rate must be a whole number from 0 to 100. Enter a value such as 50.';
    expect(within(summary).getByRole('link', { name: message })).toHaveAttribute('href', '#broker-failure-rate');
    expect(rate).toHaveAccessibleDescription(`Error: ${message}`);
    expect(rate).toBeInvalid();
    expect(rate).toHaveValue(101);
    expect(calledWith('POST', '/broker/fault-config')).toHaveLength(0);
    await userEvent.setup().click(within(summary).getByRole('link', { name: message }));
    expect(rate).toHaveFocus();

    await user.clear(rate);
    await user.type(rate, '0');
    expect(within(preview).getByText('Dead-lettered when 0% of deliveries fail').nextElementSibling).toHaveTextContent('0%');
  });

  it('starts from the rate the broker is already using', async () => {
    mockStats.brokerMode = 'PARTIAL_FAILURES';
    mockStats.brokerFailureRatePercent = 30;
    render(<App />);
    await screen.findByText('98.3%');
    await waitFor(() => expect(screen.getByLabelText('Failure rate (% of deliveries)')).toHaveValue(30));
  });

  it('changes the retry policy and shows the new schedule', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('98.3%');
    expect(screen.getByLabelText('Attempt limit')).toHaveValue(3);
    expect(screen.getAllByText(/^1 of 3 attempts/).length).toBeGreaterThan(0);

    const attempts = screen.getByLabelText('Attempt limit');
    await user.clear(attempts);
    await user.type(attempts, '4');
    const base = screen.getByLabelText('First retry delay (ms)');
    await user.clear(base);
    await user.type(base, '500');
    await user.click(screen.getByRole('button', { name: 'Apply retry policy' }));

    await waitFor(() => expect(calledWith('POST', '/outbox/retry-policy')).toHaveLength(1));
    expect(calledWith('POST', '/outbox/retry-policy')[0].body).toEqual({ maxAttempts: 4, backoffBaseMs: 500, backoffMaxMs: 60000 });
    expect(await screen.findByText(/Retry policy saved: 4 attempts before dead letter/)).toBeInTheDocument();
    expect(await screen.findByText(/retried after 0\.5 s, 1 s, 2 s \(starting at 0\.5 s/)).toBeInTheDocument();
    expect(screen.getAllByText(/^1 of 4 attempts/).length).toBeGreaterThan(0);
  });

  it('previews what the edited policy does before it is applied', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('98.3%');
    const preview = screen.getByRole('heading', { name: 'What this policy does' }).parentElement!;
    const value = (term: string) => within(preview).getByText(term).nextElementSibling;
    expect(value('Longest outage an event rides out')).toHaveTextContent('6 s');
    expect(value('Dead-lettered when 50% of deliveries fail')).toHaveTextContent('12.5%');
    expect(value('Attempts per event when 50% fail')).toHaveTextContent('1.75');

    const attempts = screen.getByLabelText('Attempt limit');
    await user.clear(attempts);
    await user.type(attempts, '5');
    // 2 + 4 + 8 + 16 s; half of deliveries failing five times in a row is 1 in 32.
    expect(value('Longest outage an event rides out')).toHaveTextContent('30 s');
    expect(value('Dead-lettered when 50% of deliveries fail')).toHaveTextContent('3.1%');
    expect(value('Attempts per event when 50% fail')).toHaveTextContent('1.94');
    expect(calledWith('POST', '/outbox/retry-policy')).toHaveLength(0);

    const max = screen.getByLabelText('Longest delay (ms)');
    await user.clear(max);
    expect(within(preview).getByText(/Enter whole numbers within the limits/)).toBeInTheDocument();
    await user.type(max, '1000');
    expect(within(preview).getByText(/with the longest delay at least the first/)).toBeInTheDocument();
    await user.clear(max);
    await user.type(max, '600000');
    // 2 + 4 + 8 + 16 s again: the cap is above every delay.
    expect(value('Longest outage an event rides out')).toHaveTextContent('30 s');

    await user.clear(attempts);
    await user.type(attempts, '10');
    // 2 + 4 + ... + 512 s = 1022 s.
    expect(value('Longest outage an event rides out')).toHaveTextContent('17 min');
    expect(value('Dead-lettered when 50% of deliveries fail')).toHaveTextContent('0.1%');
  });

  it('restores the default retry policy', async () => {
    mockStats.retryPolicy = { maxAttempts: 5, backoffBaseMs: 1000, backoffMaxMs: 30000 };
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('98.3%');
    // The form follows the loaded policy in an effect after the stats arrive.
    await waitFor(() => expect(screen.getByLabelText('Attempt limit')).toHaveValue(5));

    await user.click(screen.getByRole('button', { name: 'Use default policy' }));
    await waitFor(() => expect(calledWith('DELETE', '/outbox/retry-policy')).toHaveLength(1));
    expect(await screen.findByText('Default retry policy restored: 3 attempts before dead letter.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('Attempt limit')).toHaveValue(3));
    expect(screen.getByLabelText('First retry delay (ms)')).toHaveValue(2000);
    expect(screen.getByText(/retried after 2 s, 4 s/)).toBeInTheDocument();
  });

  it('reports a rejected retry policy and keeps the saved one', async () => {
    policyError = 'backoffMaxMs (1000) must be at least backoffBaseMs (2000)';
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('98.3%');
    const max = screen.getByLabelText('Longest delay (ms)');
    await user.clear(max);
    await user.type(max, '1000');
    await user.click(screen.getByRole('button', { name: 'Apply retry policy' }));
    expect(await screen.findByText(policyError)).toHaveClass('text-bad');
    expect(screen.getByText(/retried after 2 s, 4 s/)).toBeInTheDocument();
    // A server refusal has no single field to blame, so the summary lists it without a link and keeps focus.
    const summary = screen.getByRole('group', { name: 'There is a problem' });
    await waitFor(() => expect(summary).toHaveFocus());
    expect(within(summary).queryByRole('link')).toBeNull();
    expect(max).toHaveValue(1000);
  });

  it('shows a summary that links to each retry policy field that cannot be sent, and keeps what was typed', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText('98.3%');
    const attempts = screen.getByLabelText('Attempt limit');
    const base = screen.getByLabelText('First retry delay (ms)');
    await user.clear(attempts);
    await user.type(attempts, '15');
    await user.clear(base);
    await user.click(screen.getByRole('button', { name: 'Apply retry policy' }));

    const summary = await screen.findByRole('group', { name: 'There is a problem' });
    await waitFor(() => expect(summary).toHaveFocus());
    const links = within(summary).getAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual([
      'Attempt limit must be a whole number from 1 to 10. Change it and apply again.',
      'First retry delay (ms) is empty. Enter a whole number from 100 to 60000.',
    ]);
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['#policy-attempts', '#policy-base']);
    expect(attempts).toBeInvalid();
    expect(attempts).toHaveValue(15);
    expect(base).toHaveValue(null);
    expect(calledWith('POST', '/outbox/retry-policy')).toHaveLength(0);

    await user.click(links[1]);
    expect(base).toHaveFocus();

    await user.type(base, '2000');
    await user.clear(attempts);
    await user.type(attempts, '4');
    await user.click(screen.getByRole('button', { name: 'Apply retry policy' }));
    await waitFor(() => expect(calledWith('POST', '/outbox/retry-policy')).toHaveLength(1));
    expect(screen.queryByRole('group', { name: 'There is a problem' })).toBeNull();
  });

  it('lists events waiting for a retry in the fault simulator', async () => {
    render(<App />);
    const heading = await screen.findByRole('heading', { name: 'Waiting for retry' });
    const results = heading.parentElement!;
    expect(await within(results).findByText('evt_retry')).toBeInTheDocument();
    expect(within(results).getByText(/A failed delivery is retried after 2 s, 4 s/)).toBeInTheDocument();
  });

  it('shows a load error and recovers on retry', async () => {
    failStats = true;
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('database is locked');
    failStats = false;
    await user.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByText('98.3%')).toBeInTheDocument();
    // The Retry button went away with the alert; focus must not fall back to the page.
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
  });

  it('refreshes on a timer and stops after unmount', async () => {
    vi.useFakeTimers();
    const { unmount } = render(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const initial = calledWith('GET', '/stats').length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(calledWith('GET', '/stats').length).toBe(initial + 2);
    unmount();
    await vi.advanceTimersByTimeAsync(5000);
    expect(calledWith('GET', '/stats').length).toBe(initial + 2);
  });

  it('uses no emoji in the visible text', async () => {
    render(<App />);
    await screen.findByText('98.3%');
    expect(document.body.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});
