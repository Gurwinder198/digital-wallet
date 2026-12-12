export const config = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/wallet',
  port: Number(process.env.PORT ?? 3000),
  host: process.env.HOST ?? '0.0.0.0',
  poolSize: Number(process.env.DB_POOL_SIZE ?? 20),
  adminKey: process.env.ADMIN_KEY ?? 'dev-admin-key',
  timezone: process.env.APP_TIMEZONE ?? 'Asia/Kolkata',
  // Reconciliation + flag explanations run at 02:30 IST every night by default.
  nightlyCron: process.env.NIGHTLY_CRON ?? '30 2 * * *',
  llm: {
    provider: (process.env.LLM_PROVIDER ?? 'mock') as 'mock' | 'openrouter',
    openRouterApiKey: process.env.OPENROUTER_API_KEY ?? '',
    openRouterModel: process.env.OPENROUTER_MODEL ?? 'openai/gpt-4o-mini',
    openRouterBaseUrl: process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1',
    timeoutMs: Number(process.env.LLM_TIMEOUT_MS ?? 15000),
  },
};
