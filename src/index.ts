import { createApplication } from './container';

const SHUTDOWN_TIMEOUT_MS = 10_000;

const main = async (): Promise<void> => {
  const { app, env, shutdown } = await createApplication();

  let shuttingDown = false;

  const stop = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    app.log.info({ signal }, 'shutting down');

    // Exit anyway rather than letting the orchestrator's SIGKILL cut the logs
    // off mid-sentence.
    const timer = setTimeout(() => {
      app.log.error('graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref();

    void shutdown()
      .then(() => {
        app.log.info('shutdown complete');
        process.exit(0);
      })
      .catch((error: unknown) => {
        app.log.error({ err: error }, 'error during shutdown');
        process.exit(1);
      });
  };

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      stop(signal);
    });
  }

  await app.listen({ port: env.PORT, host: env.HOST });
};

void main().catch((error: unknown) => {
  // No logger yet — config or a connection failed before one existed.
  process.stderr.write(
    `fatal: failed to start\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
});
