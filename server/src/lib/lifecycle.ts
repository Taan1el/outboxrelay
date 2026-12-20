import type { Server } from 'node:http';
import type { Logger } from 'pino';

/** Shared between the probes and the shutdown handler. */
export interface Lifecycle {
  shuttingDown: boolean;
}

export const SHUTDOWN_TIMEOUT_MS = 10_000;

interface ShutdownDeps {
  server: Pick<Server, 'close' | 'closeIdleConnections' | 'closeAllConnections'>;
  lifecycle: Lifecycle;
  /** Stops background work and closes the database. */
  closeResources: () => void | Promise<void>;
  logger: Pick<Logger, 'info' | 'error'>;
  exit: (code: number) => void;
  timeoutMs?: number;
}

/**
 * Returns the function to call on SIGTERM or SIGINT. The first call fails readiness, stops
 * accepting connections, closes idle keep-alive connections and waits for requests in flight.
 * Then it closes the database and exits 0. If that takes longer than the timeout, it closes
 * the remaining connections and exits 1. Later calls do nothing.
 */
export function createShutdown(deps: ShutdownDeps): (signal: string) => void {
  const timeoutMs = deps.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  let started = false;

  const release = async (): Promise<boolean> => {
    try {
      await deps.closeResources();
      return true;
    } catch (error) {
      deps.logger.error({ err: error, event: 'server.shutdown' }, 'closing the database failed');
      return false;
    }
  };

  return (signal) => {
    if (started) return;
    started = true;
    deps.lifecycle.shuttingDown = true;
    deps.logger.info({ event: 'server.shutdown', signal }, 'shutting down');

    const force = setTimeout(() => {
      deps.logger.error({ event: 'server.shutdown', timeoutMs }, 'shutdown timed out, closing connections');
      deps.server.closeAllConnections();
      void release().then(() => deps.exit(1));
    }, timeoutMs);
    force.unref();

    deps.server.close(() => {
      clearTimeout(force);
      void release().then((closed) => {
        deps.logger.info({ event: 'server.stopped' }, 'stopped');
        deps.exit(closed ? 0 : 1);
      });
    });
    deps.server.closeIdleConnections();
  };
}

/** Wires the shutdown function to the process signals. */
export function installShutdown(shutdown: (signal: string) => void, target: Pick<NodeJS.Process, 'on'> = process): void {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    target.on(signal, () => shutdown(signal));
  }
}
