#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CliArgumentError, getHelpText, parseCliArgs } from './cli-parser.js';
import {
  createDefaultConfigTemplate,
  generateConfigJsonSchema,
  generateTargetsJsonSchema,
  redactProxyConfigSecrets
} from './config-schema.js';
import { TargetRouter } from './router.js';
import { startProxyHttpServer } from './server/http-server.js';
import { TargetStore } from './target-store.js';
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

  if (outcome.kind === 'config-schema') {
    console.log(JSON.stringify(generateConfigJsonSchema(), null, 2));
    return;
  }

  if (outcome.kind === 'config-targets-schema') {
    console.log(JSON.stringify(generateTargetsJsonSchema(), null, 2));
    return;
  }

  if (outcome.kind === 'config-path') {
    if (outcome.resolvedPath) {
      console.log(outcome.resolvedPath);
    } else {
      console.log(
        `No config file found (searched: ${outcome.searchedPaths.join(', ')})`
      );
    }
    return;
  }

  if (outcome.kind === 'config-show') {
    const effectiveConfig = outcome.showSecrets
      ? outcome.effectiveConfig
      : redactProxyConfigSecrets(outcome.effectiveConfig);
    console.log(
      JSON.stringify(
        {
          configPath: outcome.resolvedPath ?? null,
          configSource: outcome.source,
          targetsMode: outcome.targetsMode,
          targetsFile: outcome.targetsFile ?? null,
          effectiveConfig
        },
        null,
        2
      )
    );
    return;
  }

  if (outcome.kind === 'config-validate') {
    const authSummary = outcome.config.auth
      ? `enabled (${outcome.config.auth.clients.length} client(s))`
      : 'disabled';
    console.log(
      `Valid config: ${outcome.filePath} (targets: ${outcome.config.targets.length}, auth: ${authSummary})`
    );
    return;
  }

  if (outcome.kind === 'init-config') {
    if (existsSync(outcome.targetPath) && !outcome.force) {
      throw new CliArgumentError(
        `Config file already exists: ${outcome.targetPath}. Pass --force to overwrite.`,
        { showHelp: false }
      );
    }
    mkdirSync(path.dirname(outcome.targetPath), { recursive: true });
    const template = createDefaultConfigTemplate();
    writeFileSync(outcome.targetPath, JSON.stringify(template, null, 2) + '\n', 'utf8');
    console.log(`Created config file: ${outcome.targetPath}`);
    console.log('Next steps:');
    console.log(`  1. Edit "auth.clients" (or optional static "targets") in ${outcome.targetPath}`);
    console.log(`  2. Validate: npx mcp-route-proxy config validate ${outcome.targetPath}`);
    console.log('  3. Inspect:  npx mcp-route-proxy config show');
    console.log('  4. Start:    npx mcp-route-proxy (then manage targets via /api/targets)');
    return;
  }

  const { config, configPath, configSource, targetsMode, targetsFile } = outcome;
  const logger = createConsoleLogger();
  if (configPath) {
    logger.info(`Loaded config (${configSource}): ${configPath}`);
  }

  let targetStore: TargetStore | undefined;
  let runtimeConfig = config;
  if (targetsMode === 'dynamic' && targetsFile) {
    targetStore = new TargetStore(targetsFile);
    const persistedTargets = await targetStore.load();
    runtimeConfig = {
      ...config,
      targets: persistedTargets
    };
    logger.info(`Targets mode: dynamic (${targetsFile})`);
  } else {
    logger.info('Targets mode: static');
  }

  const router = new TargetRouter(runtimeConfig, logger);

  let running: Awaited<ReturnType<typeof startProxyHttpServer>>;
  try {
    await router.initialize();
    running = await startProxyHttpServer(runtimeConfig, router, logger, {
      targetsMode,
      ...(targetStore ? { targetStore } : {})
    });
  } catch (error) {
    await router.close().catch(() => {});
    throw error;
  }

  logger.info(`Listening on http://${running.host}:${running.port}`);
  logger.info(
    `Streamable HTTP endpoint: ${running.mcpUrl} (${runtimeConfig.stateless ? 'stateless' : 'stateful'})`
  );
  logger.info(`Targets management API: ${running.apiTargetsUrl}`);
  if (running.tokenUrl && runtimeConfig.auth) {
    logger.info(
      `OAuth 2.0 client_credentials token endpoint: ${running.tokenUrl} (${runtimeConfig.auth.clients.length} client(s), ttl=${runtimeConfig.auth.tokenTtlSeconds}s)`
    );
  }
  logger.info(`Health check endpoint: ${running.healthUrl}`);
  logger.info(`Injected required route param: ${runtimeConfig.routeParamName}`);
  logger.info(
    `Configured targets (${runtimeConfig.targets.length}): ${
      runtimeConfig.targets.length > 0
        ? runtimeConfig.targets.map((t) => `${t.id}=${t.url}`).join(', ')
        : '(none)'
    }`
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
    console.error(`Error: ${error.message}`);
    if (error.showHelp) {
      console.error('');
      console.error(getHelpText());
    }
    process.exit(1);
  }
  console.error(
    `[mcp-route-proxy] Fatal error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`
  );
  process.exit(1);
});
