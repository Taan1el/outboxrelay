import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { OutboxEvent } from '../../../shared/types.js';

const services = vi.hoisted(() => ({ retryDeadLetter: vi.fn() }));
vi.mock('../services/index.js', () => services);

import { Pipeline } from '../components/Pipeline.js';

const dead = (n: number): OutboxEvent => ({
  id: `evt_dead_${n}`,
  aggregateType: 'Order',
  aggregateId: `ord_${n}`,
  eventType: 'ORDER_CONFIRMED',
  payload: {},
  status: 'DEAD_LETTER',
  retryCount: 3,
  leasedUntil: null,
  availableAt: null,
  createdAt: new Date(Date.UTC(2026, 2, 1, 10, 0, n)).toISOString(),
  publishedAt: null,
  errorMessage: 'Broker refused connection',
});

const pending = (event: OutboxEvent): OutboxEvent => ({ ...event, status: 'PENDING', retryCount: 0 });

beforeEach(() => {
  services.retryDeadLetter.mockReset();
  services.retryDeadLetter.mockResolvedValue(undefined);
});

describe('focus after a dead letter is replayed', () => {
  it('moves to the replay button of the row that took its place, then to the lane heading', async () => {
    const user = userEvent.setup();
    const [first, second, third] = [dead(3), dead(2), dead(1)]; // newest first in the lane
    const props = { isPolling: false, maxAttempts: 3, onPollNow: () => {}, onReplayed: () => {} };
    const { rerender } = render(<Pipeline events={[first, second, third]} {...props} />);
    const lane = () => screen.getByRole('heading', { name: 'Dead letter' }).closest('section')!;

    await user.click(within(lane()).getByRole('button', { name: /Replay evt_dead_2/ }));
    expect(services.retryDeadLetter).toHaveBeenCalledWith('evt_dead_2');
    rerender(<Pipeline events={[first, pending(second), third]} {...props} />);
    await waitFor(() => expect(within(lane()).getByRole('button', { name: /Replay evt_dead_1/ })).toHaveFocus());

    await user.click(within(lane()).getByRole('button', { name: /Replay evt_dead_1/ }));
    rerender(<Pipeline events={[first, pending(second), pending(third)]} {...props} />);
    await waitFor(() => expect(within(lane()).getByRole('button', { name: /Replay evt_dead_3/ })).toHaveFocus());

    await user.click(within(lane()).getByRole('button', { name: /Replay evt_dead_3/ }));
    rerender(<Pipeline events={[pending(first), pending(second), pending(third)]} {...props} />);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Dead letter' })).toHaveFocus());
    expect(document.body).not.toHaveFocus();
  });

  it('leaves focus alone when the replay fails', async () => {
    const user = userEvent.setup();
    services.retryDeadLetter.mockRejectedValue(new Error('database is locked'));
    render(<Pipeline events={[dead(1)]} isPolling={false} maxAttempts={3} onPollNow={() => {}} onReplayed={() => {}} />);
    const button = screen.getByRole('button', { name: /Replay evt_dead_1/ });
    await user.click(button);
    expect(await screen.findByText('database is locked')).toBeInTheDocument();
    expect(button).toHaveFocus();
  });
});
