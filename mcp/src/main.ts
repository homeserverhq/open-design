import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { POLICY_OPEN_DESIGN_VERSION } from './policy.js';
import { createApp, listen } from './server.js';
import { TokenConfigError, TokenStore } from './tokens.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  let tokenStore: TokenStore;
  try {
    tokenStore = new TokenStore(config.tokensFile, logger);
  } catch (error) {
    logger.error('startup.token_config_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
    return;
  }

  const started = createApp({ config, tokenStore, logger });
  const server = await listen(started.app, config.host, config.port);
  logger.info('server.listening', {
    host: config.host,
    port: config.port,
    daemonUrl: config.daemonUrl,
    odCliPath: config.odCliPath,
    openDesignPolicy: POLICY_OPEN_DESIGN_VERSION,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('server.shutdown', { signal });
    const force = setTimeout(() => {
      logger.error('server.shutdown_timeout', {});
      process.exit(1);
    }, 10_000);
    force.unref();
    try {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections?.();
      // Closing sessions terminates active Streamable HTTP streams so
      // server.close() can finish before the force-shutdown timer.
      await started.close();
      server.closeAllConnections?.();
      await closed;
    } catch (error) {
      logger.error('server.shutdown_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      clearTimeout(force);
    }
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM').then(() => process.exit(0));
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT').then(() => process.exit(0));
  });
  process.on('SIGHUP', () => {
    logger.info('tokens.reload_requested', {});
    try {
      const revoked = tokenStore.reload();
      void started.sessions.closeRevoked(revoked);
    } catch (error) {
      if (!(error instanceof TokenConfigError)) {
        logger.error('tokens.reload_error', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });
}

main().catch((error: unknown) => {
  process.stderr.write(`${JSON.stringify({
    ts: new Date().toISOString(),
    level: 'error',
    event: 'startup.failed',
    error: error instanceof Error ? error.message : String(error),
  })}\n`);
  process.exitCode = 1;
});
