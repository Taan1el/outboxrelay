import { createApp } from './app.js';
import { createShutdown, installShutdown } from './lib/lifecycle.js';

const parsedPort = Number.parseInt(process.env.PORT ?? '', 10);
const port = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 4003;
const { app, outboxService, lifecycle, logger } = createApp();

const server = app.listen(port, () => {
  logger.info({ event: 'server.started', port, api: '/api', nodeEnv: process.env.NODE_ENV ?? 'development' }, 'listening');
});

installShutdown(
  createShutdown({
    server,
    lifecycle,
    closeResources: () => outboxService.close(),
    logger,
    exit: (code) => process.exit(code),
  }),
);
