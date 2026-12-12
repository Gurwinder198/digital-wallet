/**
 * Runs the 10 sample statement questions against the configured LLM (e.g. OpenRouter) and
 * compares what the model parsed with the expected JSON. Builds its own scratch database.
 *
 *   LLM_PROVIDER=openrouter OPENROUTER_API_KEY=sk-or-... \
 *   DATABASE_ADMIN_URL=postgres://postgres:postgres@localhost:5432/postgres npm run qa:samples
 */
import pg from 'pg';
import { createPool } from '../src/db.js';
import { getLlmClient, registerMockQuestions } from '../src/llm/client.js';
import { answerStatementQuestion } from '../src/llm/statementQa.js';
import { migrate } from '../src/migrate.js';
import { buildQaDataset, QA_SAMPLES, QA_TODAY, UNSUPPORTED_SAMPLES } from '../tests/fixtures/qaSamples.js';

const ADMIN_URL = process.env.DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const DB = 'wallet_qa_samples';

async function main() {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  await admin.end();
  const u = new URL(ADMIN_URL);
  u.pathname = `/${DB}`;
  await migrate(u.toString());
  const pool = createPool(u.toString(), 4);
  registerMockQuestions(Object.fromEntries(QA_SAMPLES.map((s) => [s.question, s.llm])));
  const data = await buildQaDataset(pool);
  const llm = getLlmClient();
  console.log(`LLM: ${llm.model}; "today" = ${QA_TODAY}\n`);

  let pass = 0;
  for (const s of QA_SAMPLES) {
    const r = await answerStatementQuestion(pool, llm, data.asha.userId, s.question, QA_TODAY);
    const ok = r.supported && r.value === s.expect.value;
    if (ok) pass++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${s.question}\n      -> ${r.answer}\n      parsed=${JSON.stringify(r.interpreted_as ?? null)} ids=${JSON.stringify(r.transfer_ids ?? [])}\n`);
  }
  for (const q of UNSUPPORTED_SAMPLES) {
    const r = await answerStatementQuestion(pool, llm, data.asha.userId, q, QA_TODAY);
    if (!r.supported) pass++;
    console.log(`${!r.supported ? 'PASS' : 'FAIL'}  ${q}\n      -> ${r.answer}\n`);
  }
  console.log(`${pass}/${QA_SAMPLES.length + UNSUPPORTED_SAMPLES.length} as expected`);
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
