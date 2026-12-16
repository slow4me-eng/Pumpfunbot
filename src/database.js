import pg from 'pg';
const { Pool } = pg;

let pool = null;
let ready = false;
export function databaseStatus() { return { configured: Boolean(process.env.DATABASE_URL), ready, error: null }; }

export async function initDatabase() {
  if (!process.env.DATABASE_URL) return false;
  pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false }, max: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tokens (
      mint TEXT PRIMARY KEY, payload JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS bot_events (
      id TEXT PRIMARY KEY, payload JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS paper_trades (
      id TEXT PRIMARY KEY, mint TEXT NOT NULL, side TEXT NOT NULL, payload JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS bot_state (
      id INTEGER PRIMARY KEY CHECK (id = 1), payload JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  ready = true;
  return true;
}
export async function loadSnapshot() {
  if (!ready) return null;
  const [tokens, events, trades, state] = await Promise.all([
    pool.query('SELECT payload FROM tokens ORDER BY updated_at DESC LIMIT 1000'),
    pool.query('SELECT payload FROM bot_events ORDER BY created_at DESC LIMIT 100'),
    pool.query('SELECT payload FROM paper_trades ORDER BY created_at DESC LIMIT 500'),
    pool.query('SELECT payload FROM bot_state WHERE id=1')
  ]);
  return { tokens: tokens.rows.map(r=>r.payload), events: events.rows.map(r=>r.payload), trades: trades.rows.map(r=>r.payload), paper: state.rows[0]?.payload || null };
}
export async function saveToken(token) {
  if (!ready) return;
  await pool.query('INSERT INTO tokens(mint,payload,updated_at) VALUES($1,$2,NOW()) ON CONFLICT(mint) DO UPDATE SET payload=EXCLUDED.payload,updated_at=NOW()', [token.mint, token]);
}
export async function saveEvent(event) {
  if (!ready) return;
  await pool.query('INSERT INTO bot_events(id,payload,created_at) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING', [event.id,event,event.at]);
}
export async function saveTrade(trade) {
  if (!ready) return;
  await pool.query('INSERT INTO paper_trades(id,mint,side,payload,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING', [trade.id,trade.mint,trade.side,trade,trade.at]);
}
export async function savePaper(paper) {
  if (!ready) return;
  await pool.query('INSERT INTO bot_state(id,payload,updated_at) VALUES(1,$1,NOW()) ON CONFLICT(id) DO UPDATE SET payload=EXCLUDED.payload,updated_at=NOW()', [paper]);
}
