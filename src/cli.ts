#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { CliArgumentError, getHelpText, parseCliArgs } from './cli-parser.js';
import { TargetRouter } from './router.js';
import { startProxyHttpServer } from './server/http-server.js';
import type { Logger } from './types.js';

function createConsoleLogger(): Logger {
  return {
    info: (message: string) => console.log(`[mcp-route-proxy] ${message}`),
    warn: (message: string) => console.warn(`[mcp-route-proxy] WARN: ${message}`),
    error: (message: string) => console.error(`[mcp-route-proxy] ERROR: ${message}`)
  };
}

function readPackageVersion(): string {
  try {
    const pkgUrl = new URL('../package.json', import.meta.url);
    const pkg = JSON.parse(readFileSync(pkgUrl, 'utf8')) as { version?: string };
    return pkg.version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
}

async function main(): Promise<void> {
  const outcome = parseCliArgs(process.argv.slice(2));

  if (outcome.kind === 'help') {
    console.log(getHelpText());
    return;
  }

  if (outcome.kind === 'version') {
    console.log(readPackageVersion());
    return;
  }

  const { config } = outcome;
  const logger = createConsoleLogger();
  const router = new TargetRouter(config, logger);

  let running: Awaited<ReturnType<typeof startProxyHttpServer>>;
  try {
    await router.initialize();
    running = await startProxyHttpServer(config, router, logger);
  } catch (error) {
    await router.close().catch(() => {});
    throw error;
  }

  logger.info(`Listening on http://${running.host}:${running.port}`);
  logger.info(
    `Streamable HTTP endpoint: ${running.mcpUrl} (${config.stateless ? 'stateless' : 'stateful'})`
  );
  if (running.tokenUrl && config.auth) {
    logger.info(
      `OAuth 2.0 client_credentials token endpoint: ${running.tokenUrl} (${config.auth.clients.length} client(s), ttl=${config.auth.tokenTtlSeconds}s)`
    );
  }
  logger.info(`Health check endpoint: ${running.healthUrl}`);
  logger.info(`Injected required route param: ${config.routeParamName}`);
  logger.info(
    `Configured targets (${config.targets.length}): ${config.targets
      .map((t) => `${t.id}=${t.url}`)
      .join(', ')}`
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info(`Received ${signal}, shutting down...`);
    try {
      await running.close();
      process.exit(0);
    } catch (error) {
      logger.error(
        `Error during shutdown: ${error instanceof Error ? error.message : String(error)}`
      );
      process.exit(1);
    }
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch((error) => {
  if (error instanceof CliArgumentError) {
    console.error(`Error: ${error.message}\n`);
    console.error(getHelpText());
    process.exit(1);
  }
  console.error(
    `[mcp-route-proxy] Fatal error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`
  );
  process.exit(1);
});
