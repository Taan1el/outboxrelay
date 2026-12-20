import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createShutdown, installShutdown, type Lifecycle } from '../src/lib/lifecycle.js';

function fakeServer() {
  const server = {
    closeCallback: undefined as undefined | (() => void),
    close: vi.fn((callback?: () => void) => { server.closeCallback = callback; }),
    closeIdleConnections: vi.fn(),
    closeAllConnections: vi.fn(),
  };
  return server;
}

const logger = () => ({ info: vi.fn(), error: vi.fn() });

describe('graceful shutdown', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('fails readiness, stops listening, drops idle connections, then closes the database and exits 0', async () => {
    const server = fakeServer();
    const lifecycle: Lifecycle = { shuttingDown: false };
    const closeResources = vi.fn();
    const exit = vi.fn();
    const shutdown = createShutdown({ server, lifecycle, closeResources, logger: logger(), exit });

    shutdown('SIGTERM');
    expect(lifecycle.shuttingDown).toBe(true);
    expect(server.close).toHaveBeenCalledOnce();
    expect(server.closeIdleConnections).toHaveBeenCalledOnce();
    expect(closeResources).not.toHaveBeenCalled();

    server.closeCallback?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(closeResources).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
    expect(server.closeAllConnections).not.toHaveBeenCalled();
  });

  it('runs once however many signals arrive', () => {
    const server = fakeServer();
    const shutdown = createShutdown({ server, lifecycle: { shuttingDown: false }, closeResources: vi.fn(), logger: logger(), exit: vi.fn() });
    shutdown('SIGTERM');
    shutdown('SIGINT');
    expect(server.close).toHaveBeenCalledOnce();
  });

  it('forces the remaining connections closed and exits 1 when requests do not finish in time', async () => {
    const server = fakeServer();
    const closeResources = vi.fn();
    const exit = vi.fn();
    const log = logger();
    createShutdown({ server, lifecycle: { shuttingDown: false }, closeResources, logger: log, exit, timeoutMs: 10_000 })('SIGTERM');

    await vi.advanceTimersByTimeAsync(9_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(server.closeAllConnections).toHaveBeenCalledOnce();
    expect(closeResources).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
    expect(log.error).toHaveBeenCalled();
  });

  it('waits ten seconds by default', async () => {
    const server = fakeServer();
    const exit = vi.fn();
    createShutdown({ server, lifecycle: { shuttingDown: false }, closeResources: vi.fn(), logger: logger(), exit })('SIGINT');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('exits 1 and logs when closing the database fails', async () => {
    const server = fakeServer();
    const exit = vi.fn();
    const log = logger();
    createShutdown({
      server,
      lifecycle: { shuttingDown: false },
      closeResources: () => { throw new Error('disk gone'); },
      logger: log,
      exit,
    })('SIGTERM');
    server.closeCallback?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(exit).toHaveBeenCalledWith(1);
    expect(log.error).toHaveBeenCalled();
  });

  it('is started by SIGTERM and SIGINT without sending a real signal', () => {
    const target = new EventEmitter() as unknown as Pick<NodeJS.Process, 'on'>;
    const shutdown = vi.fn();
    installShutdown(shutdown, target);
    (target as unknown as EventEmitter).emit('SIGTERM');
    (target as unknown as EventEmitter).emit('SIGINT');
    expect(shutdown.mock.calls).toEqual([['SIGTERM'], ['SIGINT']]);
  });
});
