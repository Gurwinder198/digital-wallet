import { buildApp } from './app.js';
import { config } from './config.js';
import { createPool } from './db.js';

const pool = createPool();
const app = buildApp({ pool, logger: true });

app
  .listen({ port: config.port, host: config.host })
  .then(() => app.log.info(`wallet API listening on ${config.host}:${config.port} (LLM provider: ${config.llm.provider})`))
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  });
}
