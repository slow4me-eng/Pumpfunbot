import 'dotenv/config';
import express from 'express';
import WebSocket from 'ws';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDatabase, loadSnapshot, saveToken, saveEvent, saveTrade, savePaper, saveObservation, databaseStatus, readReportData } from './database.js';
import { inspectOnChain, analyseToken } from './providers.js';
import { runAgentCycle } from './agents.js';
import { researchContext } from './research-playbook.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

const PORT = Number(process.env.PORT || 10000);
const MAX_TOKENS = Math.max(50, Math.min(1000, Number(process.env.MAX_TOKENS || 250)));
const STARTING_SOL = Math.max(0.1, Number(process.env.PAPER_STARTING_SOL || 10));

const watchedMints = new Set();
const observedWallets = new Map();
let agentReport = { updatedAt:null, cycleMinutes:4, mode:'paper-only', agents:[] };
const MAX_WATCHED_MINTS = Math.max(100, Math.min(5000, Number(process.env.MAX_WATCHED_MINTS || 4000)));

const state = {
  connected: false,
  source: 'PumpPortal',
  lastMessageAt: null,
  startedAt: new Date().toISOString(),
  tokens: new Map(),
  trades: [],
  events: [],
  paper: { startingSol: STARTING_SOL, cashSol: STARTING_SOL, realizedPnlSol: 0, positions: {}, auto: { enabled:false, tradeSizeSol:0.01, maxOpenPositions:3, takeProfitPct:15, stopLossPct:10, maxHoldMinutes:5, minSamples:8, minMomentumPct:2, minBuyPressure:1.8, minVolumeSol:0.08, lastEntryAtByMint:{}, activeStrategy:'Selective momentum confirmation' } },
  feedStatus: 'starting',
  errors: [],
  migratedCount: 0,
  tradeMessages: 0,
  subscribedTokens: 0,
  tradeSubscriptionsSent: 0,
  lastTradeAt: null,
  lastSubscriptionAt: null,
  tradeStreamError: null,
  autoEntrySkips: { noPrice:0, capacity:0, insufficientCash:0 }
};

function logEvent(type, message, data = {}) {
  state.events.unshift({ id: crypto.randomUUID(), at: new Date().toISOString(), type, message, data });
  state.events = state.events.slice(0, 100);
  saveEvent(state.events[0]).catch(err => console.error('DB event save failed:', err.message));
}
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }
function cleanToken(raw) {
  const mint = raw.mint || raw.mintAddress || raw.tokenAddress || raw.address;
  if (!mint || typeof mint !== 'string') return null;
  return {
    mint,
    name: String(raw.name || raw.symbol || 'Unknown').slice(0, 80),
    symbol: String(raw.symbol || '').slice(0, 20),
    uri: raw.uri || null,
    marketCapSol: num(raw.marketCapSol ?? raw.market_cap_sol),
    virtualSolReserves: num(raw.vSolInBondingCurve ?? raw.virtualSolReserves),
    virtualTokenReserves: num(raw.vTokensInBondingCurve ?? raw.virtualTokenReserves),
    creator: raw.traderPublicKey || raw.creator || null,
    createdAt: new Date().toISOString(),
    lastTradeAt: null,
    buyCount: 0,
    sellCount: 0,
    volumeSol: 0,
    lastPriceSol: null,
    source: 'PumpPortal'
  };
}
function scoreToken(t) {
  let score = 0;
  const reasons = [];
  if (t.buyCount >= 3) { score += 15; reasons.push('early buy activity'); }
  if (t.buyCount > t.sellCount * 1.5) { score += 20; reasons.push('buys exceed sells'); }
  if (t.volumeSol >= 1) { score += 15; reasons.push('volume observed'); }
  if (t.volumeSol >= 5) { score += 10; reasons.push('higher observed volume'); }
  if (t.marketCapSol && t.marketCapSol > 0) { score += 10; reasons.push('market cap available'); }
  if (t.creator) { score += 5; reasons.push('creator identified'); }
  if (t.sellCount > t.buyCount) score -= 20;
  return { score: Math.max(0, Math.min(100, score)), reasons };
}

function autoPaperEvaluate(token) {
  const cfg = state.paper.auto;
  if (!cfg?.enabled) return;
  const now = Date.now();
  const pos = state.paper.positions[token.mint];
  if (pos?.auto) {
    if (!token.lastPriceSol || token.lastPriceSol <= 0) return;
    const pnlPct = (token.lastPriceSol / pos.entryPriceSol - 1) * 100;
    const ageMin = (now - Date.parse(pos.openedAt)) / 60000;
    const reason = pnlPct >= cfg.takeProfitPct ? 'take-profit' : pnlPct <= -cfg.stopLossPct ? 'stop-loss' : ageMin >= cfg.maxHoldMinutes ? 'time-exit' : null;
    if (!reason) return;
    const proceeds = pos.quantity * token.lastPriceSol;
    const pnl = proceeds - pos.costSol;
    state.paper.cashSol += proceeds;
    state.paper.realizedPnlSol += pnl;
    delete state.paper.positions[token.mint];
    const trade = { id:crypto.randomUUID(),side:'SELL',mint:token.mint,name:token.name,amountSol:proceeds,priceSol:token.lastPriceSol,pnlSol:pnl,reason,at:new Date().toISOString(),mode:'paper-auto',strategy:pos.strategy };
    state.trades.unshift(trade); state.trades=state.trades.slice(0,500);
    logEvent('auto_paper_sell', 'Automated exploration exit: '+token.name, {mint:token.mint,pnlSol:pnl,reason,strategy:pos.strategy});
    saveTrade(trade).catch(err=>console.error('DB trade save failed:',err.message));
    savePaper(state.paper).catch(err=>console.error('DB paper save failed:',err.message));
    return;
  }
  // Selective paper entry: never buy merely because a token printed its first price.
  // Require a sufficiently populated, time-spread sample and corroborating momentum,
  // buy pressure and volume. This remains a research filter, not a claim of edge.
  if (!token.lastPriceSol || token.lastPriceSol <= 0) { state.autoEntrySkips.noPrice++; return; }
  if (Object.keys(state.paper.positions).length >= cfg.maxOpenPositions) { state.autoEntrySkips.capacity++; return; }
  if (state.paper.cashSol < cfg.tradeSizeSol) { state.autoEntrySkips.insufficientCash++; return; }
  if (cfg.lastEntryAtByMint?.[token.mint]) return;
  const history=token.priceHistory||[];
  const sample=history.slice(-12);
  if(sample.length < cfg.minSamples) return;
  const spanMs=Date.parse(sample.at(-1).at)-Date.parse(sample[0].at);
  if(!Number.isFinite(spanMs)||spanMs<20000) return;
  const startPrice=sample[0].priceSol;
  const momentumPct=startPrice>0?(token.lastPriceSol/startPrice-1)*100:0;
  const buys=sample.filter(x=>x.side==='buy').length;
  const sells=sample.filter(x=>x.side==='sell').length;
  const buyPressure=(buys+1)/(sells+1);
  const volume=sample.reduce((n,x)=>n+(Number(x.solAmount)||0),0);
  // Avoid chasing an already vertical move; demand measured buy pressure and actual flow.
  if(momentumPct < cfg.minMomentumPct || momentumPct > 15 || buyPressure < cfg.minBuyPressure || volume < cfg.minVolumeSol) return;
  const qty=cfg.tradeSizeSol/token.lastPriceSol;
  const strategy='Selective momentum: '+momentumPct.toFixed(1)+'% / buy pressure '+buyPressure.toFixed(2);
  state.paper.positions[token.mint]={mint:token.mint,name:token.name,quantity:qty,costSol:cfg.tradeSizeSol,auto:true,entryPriceSol:token.lastPriceSol,openedAt:new Date().toISOString(),strategy};
  state.paper.cashSol-=cfg.tradeSizeSol;
  cfg.lastEntryAtByMint={...(cfg.lastEntryAtByMint||{}),[token.mint]:now};
  const trade={id:crypto.randomUUID(),side:'BUY',mint:token.mint,name:token.name,amountSol:cfg.tradeSizeSol,priceSol:token.lastPriceSol,at:new Date().toISOString(),mode:'paper-auto',strategy,observedTradeCount:token.priceHistory?.length||1};
  state.trades.unshift(trade); state.trades=state.trades.slice(0,500);
  logEvent('auto_paper_buy','Exploration paper entry: '+token.name,{mint:token.mint,amountSol:cfg.tradeSizeSol,priceSol:token.lastPriceSol,strategy});
  saveTrade(trade).catch(err=>console.error('DB trade save failed:',err.message));
  savePaper(state.paper).catch(err=>console.error('DB paper save failed:',err.message));
}
function observeWallet(raw, token) {
  const wallet = raw.traderPublicKey || raw.user || raw.owner;
  if (typeof wallet !== 'string' || wallet.length < 20) return;
  const side = String(raw.txType || raw.side || '').toLowerCase();
  const row = observedWallets.get(wallet) || { wallet, trades:0, buys:0, sells:0, tokens:new Set(), firstSeenAt:new Date().toISOString(), lastSeenAt:null };
  row.trades++;
  if (side === 'buy') row.buys++;
  if (side === 'sell') row.sells++;
  if (token?.mint) row.tokens.add(token.mint);
  row.lastSeenAt = new Date().toISOString();
  observedWallets.set(wallet,row);
  if (observedWallets.size > 500) observedWallets.delete(observedWallets.keys().next().value);
}

function upsertToken(raw, type = 'new') {
  const token = cleanToken(raw);
  if (!token) return;
  const prior = state.tokens.get(token.mint);
  const merged = prior
    ? { ...prior, ...Object.fromEntries(Object.entries(token).filter(([k,v]) =>
        v !== null && v !== undefined &&
        !(type === 'trade' && ['createdAt','lastTradeAt','buyCount','sellCount','volumeSol','lastPriceSol'].includes(k))
      )) }
    : token;
  merged.priceHistory = prior?.priceHistory || [];
  if (type === 'trade') {
    state.tradeMessages++;
    state.lastTradeAt = new Date().toISOString();
    state.tradeStreamError = null;
    const isBuy = String(raw.txType || raw.side || '').toLowerCase() === 'buy';
    const isSell = String(raw.txType || raw.side || '').toLowerCase() === 'sell';
    if (isBuy) merged.buyCount++;
    if (isSell) merged.sellCount++;
    saveObservation({ id:crypto.randomUUID(), mint:merged.mint, wallet:raw.traderPublicKey || raw.user || raw.owner || null, side:isBuy?'buy':isSell?'sell':'unknown', priceSol:num(raw.priceSol) || null, solAmount:num(raw.solAmount) || num(raw.amountSol) || 0, at:new Date().toISOString() });
    merged.volumeSol += num(raw.solAmount) || num(raw.amountSol) || 0;
    merged.lastTradeAt = new Date().toISOString();
    const solAmount = num(raw.solAmount);
    const tokenAmount = num(raw.tokenAmount);
    merged.lastPriceSol = num(raw.priceSol) || (solAmount > 0 && tokenAmount > 0 ? solAmount / tokenAmount : null) || merged.lastPriceSol;
    if (merged.lastPriceSol > 0) {
      const last = merged.priceHistory[merged.priceHistory.length - 1];
      if (!last || Date.now() - Date.parse(last.at) >= 1000) merged.priceHistory.push({ at:new Date().toISOString(), priceSol:merged.lastPriceSol, side:isBuy?'buy':isSell?'sell':'unknown', solAmount:solAmount||0 });
      if (merged.priceHistory.length > 2000) merged.priceHistory = merged.priceHistory.slice(-2000);
    }
  }
  const analysis = scoreToken(merged);
  merged.score = analysis.score;
  merged.reasons = analysis.reasons;
  merged.updatedAt = new Date().toISOString();
  state.tokens.set(merged.mint, merged);
  if (type === 'trade') { observeWallet(raw, merged); autoPaperEvaluate(merged); }
  saveToken(merged).catch(err => console.error('DB token save failed:', err.message));
  if (state.tokens.size > MAX_TOKENS) {
    const oldest = [...state.tokens.values()].sort((a,b) => a.updatedAt.localeCompare(b.updatedAt))[0];
    if (oldest) state.tokens.delete(oldest.mint);
  }
  if (type === 'new' && state.connected && process.env.PUMPPORTAL_API_KEY && watchedMints.size < MAX_WATCHED_MINTS && !watchedMints.has(merged.mint)) {
    try {
      const socket = globalThis.__pumpPortalSocket;
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ method: 'subscribeTokenTrade', keys: [merged.mint] }));
        watchedMints.add(merged.mint);
        state.subscribedTokens = watchedMints.size;
        state.tradeSubscriptionsSent++;
        state.lastSubscriptionAt = new Date().toISOString();
      }
    } catch (err) { logEvent('subscription_error', 'Could not subscribe to token trades', { message: err.message }); }
  }
  return merged;
}
function startPumpPortal() {
  const key = process.env.PUMPPORTAL_API_KEY;
  const url = key
    ? `wss://pumpportal.fun/api/data?api-key=${encodeURIComponent(key)}`
    : 'wss://pumpportal.fun/api/data';
  let ws;
  let retry = 2000;
  const connect = () => {
    state.feedStatus = 'connecting';
    ws = new WebSocket(url);
    globalThis.__pumpPortalSocket = ws;
    ws.on('open', () => {
      retry = 2000;
      state.connected = true;
      state.feedStatus = 'live';
      ws.send(JSON.stringify({ method: 'subscribeNewToken' }));
      ws.send(JSON.stringify({ method: 'subscribeMigration' }));
      // Restore token-trade subscriptions after reconnect; keep one socket for all streams.
      if (key) {
        // Re-subscribe every token already discovered after a reconnect/redeploy.
        const mints = [...new Set([...watchedMints, ...state.tokens.keys()])].slice(0, MAX_WATCHED_MINTS);
        for (let i=0;i<mints.length;i+=100) {
          ws.send(JSON.stringify({ method:'subscribeTokenTrade', keys:mints.slice(i,i+100) }));
          for (const mint of mints.slice(i,i+100)) watchedMints.add(mint);
          state.tradeSubscriptionsSent += mints.slice(i,i+100).length;
          state.lastSubscriptionAt = new Date().toISOString();
        }
        state.subscribedTokens = watchedMints.size;
        state.tradeStreamError = null;
      }
      if (!key) logEvent('notice', 'New-token and migration streams active; trade streams require a PumpPortal API key and funded linked wallet.');
      logEvent('connection', 'Connected to PumpPortal live feed');
    });
    ws.on('message', buffer => {
      state.lastMessageAt = new Date().toISOString();
      let msg;
      try { msg = JSON.parse(buffer.toString()); } catch { return; }
      const mint = msg.mint || msg.tokenAddress;
      if (mint) {
        const eventType = String(msg.txType || msg.side || '').toLowerCase();
        const isTrade = eventType === 'buy' || eventType === 'sell';
        const isMigration = String(msg.txType || '').toLowerCase().includes('migration') || Boolean(msg.pool);
        const t = upsertToken(msg, isTrade ? 'trade' : 'new');
        if (t && isMigration) { state.migratedCount++; logEvent('migration', `Pump.fun migration detected: ${t.name}`, { mint: t.mint }); }
        else if (t && !isTrade) logEvent('token', `New token detected: ${t.name}`, { mint: t.mint });
      } else if (msg.message || msg.error) {
        const notice = String(msg.message || msg.error).slice(0, 300);
        if (/error|invalid|unauthor|api.?key|wallet|fund|0\.02/i.test(notice)) {
          state.tradeStreamError = notice;
          if (/subscribeTokenTrade|subscribeAccountTrade|0\.02|funded wallet|funding/i.test(notice)) {
            state.paper.auto.enabled = false;
            watchedMints.clear();
            state.subscribedTokens = 0;
            savePaper(state.paper).catch(err => console.error('DB paper save failed:', err.message));
            logEvent('trade_stream_blocked', 'Automatic paper trading paused because PumpPortal trade data is unavailable', { reason: notice });
          }
        }
        logEvent('feed_notice', notice);
      }
    });
    ws.on('close', () => {
      state.connected = false;
      state.feedStatus = 'reconnecting';
      setTimeout(connect, retry);
      retry = Math.min(retry * 2, 30000);
    });
    ws.on('error', err => {
      state.connected = false;
      state.feedStatus = 'error';
      state.errors.unshift({ at: new Date().toISOString(), message: err.message });
      state.errors = state.errors.slice(0, 20);
      try { ws.close(); } catch {}
    });
  };
  connect();
}
startPumpPortal();

app.get('/api/health', (_req,res) => res.json({ ok:true, service:'pumpfunbot', feed:state.feedStatus, database:databaseStatus(), uptimeSeconds:Math.floor(process.uptime()) }));
app.get('/api/status', (_req,res) => res.json({
  connected:state.connected, feedStatus:state.feedStatus, lastMessageAt:state.lastMessageAt, database:databaseStatus(),
  tradeStreamEnabled:Boolean(process.env.PUMPPORTAL_API_KEY), tradeStreamStatus: !process.env.PUMPPORTAL_API_KEY ? 'api_key_missing' : state.tradeStreamError ? 'provider_error' : state.tradeMessages ? 'receiving_trades' : watchedMints.size ? 'subscribed_waiting_for_trades' : state.connected ? 'waiting_for_new_tokens' : 'feed_disconnected', tradeStreamError:state.tradeStreamError, tradeMessages:state.tradeMessages, lastTradeAt:state.lastTradeAt, lastSubscriptionAt:state.lastSubscriptionAt, tradeSubscriptionsSent:state.tradeSubscriptionsSent, subscribedTokens:watchedMints.size, autoEntrySkips:state.autoEntrySkips, aiProviders:{openai:Boolean(process.env.OPENAI_API_KEY),gemini:Boolean(process.env.GEMINI_API_KEY)}, migratedCount:state.migratedCount, watchedMints:watchedMints.size,
  startedAt:state.startedAt, tokenCount:state.tokens.size, mode:'paper',
  paper:{ cashSol:state.paper.cashSol, realizedPnlSol:state.paper.realizedPnlSol, openPositions:Object.keys(state.paper.positions).length, autoEnabled:Boolean(state.paper.auto?.enabled) }
}));
app.get('/api/tokens', (req,res) => {
  const q = String(req.query.q || '').toLowerCase();
  const minScore = Math.max(0, Math.min(100, Number(req.query.minScore || 0)));
  const items = [...state.tokens.values()]
    .filter(t => t.score >= minScore && (!q || t.name.toLowerCase().includes(q) || t.mint.toLowerCase().includes(q)))
    .sort((a,b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));
  res.json({ items, total:items.length });
});
app.get('/api/events', (_req,res) => res.json({ items:state.events }));
app.get('/api/paper', (_req,res) => res.json(state.paper));
app.post('/api/paper/auto', (req,res) => {
  const enabled=Boolean(req.body?.enabled);
  if (enabled && !process.env.PUMPPORTAL_API_KEY) return res.status(400).json({error:'PumpPortal trade stream API key is required before automatic paper trading can run.'});
  if (enabled && state.tradeStreamError) return res.status(503).json({error:'PumpPortal is rejecting trade-stream access. Fund the wallet linked to this API key with at least 0.02 SOL, then use Retry trade connection.'});
  if (enabled && state.connected && process.env.PUMPPORTAL_API_KEY) {
    const socket = globalThis.__pumpPortalSocket;
    const mints = [...state.tokens.keys()].filter(m => !watchedMints.has(m)).slice(0, MAX_WATCHED_MINTS);
    for (let i=0;i<mints.length;i+=100) {
      socket?.send(JSON.stringify({ method:'subscribeTokenTrade', keys:mints.slice(i,i+100) }));
      for (const mint of mints.slice(i,i+100)) watchedMints.add(mint);
      state.tradeSubscriptionsSent += mints.slice(i,i+100).length;
      state.lastSubscriptionAt = new Date().toISOString();
    }
    state.subscribedTokens = watchedMints.size;
  }
  state.paper.auto={...state.paper.auto,enabled,tradeSizeSol:0.01,maxOpenPositions:3,takeProfitPct:15,stopLossPct:10,maxHoldMinutes:5,minSamples:8,minMomentumPct:2,minBuyPressure:1.8,minVolumeSol:0.08,activeStrategy:'Selective momentum confirmation'};
  logEvent('auto_paper_config',enabled?'Broad exploration paper trading enabled':'Automatic paper trading paused');
  savePaper(state.paper).catch(err=>console.error('DB paper save failed:',err.message));
  res.json({ok:true,auto:state.paper.auto});
});
app.post('/api/paper/buy', (req,res) => {
  const { mint, amountSol } = req.body || {};
  const amount = Number(amountSol);
  const token = state.tokens.get(String(mint || ''));
  if (!token) return res.status(404).json({ error:'Token not found in current feed' });
  if (!Number.isFinite(amount) || amount <= 0 || amount > state.paper.cashSol) return res.status(400).json({ error:'Invalid amount or insufficient paper SOL' });
  const price = token.lastPriceSol;
  if (!price || price <= 0) return res.status(400).json({ error:'No reliable price available yet; cannot simulate this trade' });
  const p = state.paper.positions[mint] || { mint, name:token.name, quantity:0, costSol:0 };
  const quantity = amount / price;
  p.quantity += quantity; p.costSol += amount;
  state.paper.positions[mint] = p; state.paper.cashSol -= amount;
  state.trades.unshift({ id:crypto.randomUUID(), side:'BUY', mint, name:token.name, amountSol:amount, priceSol:price, at:new Date().toISOString(), mode:'paper' });
  logEvent('paper_trade', `Paper buy: ${token.name}`, { mint, amountSol:amount });
  savePaper(state.paper).catch(err => console.error('DB paper save failed:', err.message));
  saveTrade(state.trades[0]).catch(err => console.error('DB trade save failed:', err.message));
  res.json({ ok:true, paper:state.paper });
});
app.post('/api/paper/sell', (req,res) => {
  const { mint, percent = 100 } = req.body || {};
  const p = state.paper.positions[String(mint || '')];
  const token = state.tokens.get(String(mint || ''));
  if (!p || !token) return res.status(404).json({ error:'Position or live token not found' });
  const pct = Number(percent);
  if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return res.status(400).json({ error:'Percent must be between 0 and 100' });
  const price = token.lastPriceSol;
  if (!price || price <= 0) return res.status(400).json({ error:'No live trade price available; cannot simulate sale' });
  const qty = p.quantity * pct / 100;
  const proceeds = qty * price;
  const cost = p.costSol * pct / 100;
  p.quantity -= qty; p.costSol -= cost;
  state.paper.cashSol += proceeds;
  state.paper.realizedPnlSol += proceeds - cost;
  if (p.quantity <= 1e-12) delete state.paper.positions[mint];
  state.trades.unshift({ id:crypto.randomUUID(), side:'SELL', mint, name:p.name, amountSol:proceeds, priceSol:price, pnlSol:proceeds-cost, at:new Date().toISOString(), mode:'paper' });
  logEvent('paper_trade', `Paper sell: ${p.name}`, { mint, proceeds, pnlSol:proceeds-cost });
  savePaper(state.paper).catch(err => console.error('DB paper save failed:', err.message));
  saveTrade(state.trades[0]).catch(err => console.error('DB trade save failed:', err.message));
  res.json({ ok:true, paper:state.paper });
});
app.get('/api/trades', (_req,res) => res.json({ items:state.trades.slice(0,100) }));

app.get('/api/report', async (req,res) => {
  try {
    const date = String(req.query.date || new Date().toISOString().slice(0,10));
    const offsetMinutes = Math.max(-720, Math.min(840, Number(req.query.utcOffsetMinutes ?? 120)));
    if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(date)) return res.status(400).json({error:'date must use YYYY-MM-DD'});
    const localStart = new Date(`${date}T00:00:00.000Z`);
    if (!Number.isFinite(localStart.getTime())) return res.status(400).json({error:'Invalid date'});
    const start = new Date(localStart.getTime() - offsetMinutes * 60000);
    const end = new Date(start.getTime() + 86400000);
    const db = await readReportData(start.toISOString(), end.toISOString());
    const inMemoryTrades = state.trades.filter(t => {
      const at = Date.parse(t.at || t.createdAt || '');
      return Number.isFinite(at) && at >= start.getTime() && at < end.getTime();
    });
    const tradeMap = new Map();
    for (const trade of [...db.trades, ...inMemoryTrades]) if (trade?.id) tradeMap.set(trade.id, trade);
    const trades = [...tradeMap.values()].sort((a,b)=>Date.parse(a.at||0)-Date.parse(b.at||0));
    const sells = trades.filter(t => String(t.side).toUpperCase()==='SELL');
    const pnlValues = sells.map(t => Number(t.pnlSol)).filter(Number.isFinite);
    const wins = pnlValues.filter(v=>v>0).length;
    const losses = pnlValues.filter(v=>v<0).length;
    const byToken = new Map();
    for (const t of trades) {
      const key = t.mint || t.name || 'unknown';
      const row = byToken.get(key) || {mint:t.mint||null,name:t.name||'Unknown',buys:0,sells:0,realizedPnlSol:0};
      if (String(t.side).toUpperCase()==='BUY') row.buys++;
      if (String(t.side).toUpperCase()==='SELL') { row.sells++; row.realizedPnlSol += Number(t.pnlSol)||0; }
      byToken.set(key,row);
    }
    res.json({
      reportVersion:1, generatedAt:new Date().toISOString(), date, timezoneOffsetMinutes:offsetMinutes,
      period:{start:start.toISOString(),end:end.toISOString()},
      dataSources:{database:db.available,databaseReason:db.reason||null,inMemoryTradeRecords:inMemoryTrades.length,databaseTradeRecords:db.trades.length},
      summary:{tradeRecords:trades.length,buyRecords:trades.filter(t=>String(t.side).toUpperCase()==='BUY').length,sellRecords:sells.length,wins,losses,winRatePct:pnlValues.length?Number((wins/pnlValues.length*100).toFixed(2)):null,realizedPnlSol:Number(pnlValues.reduce((a,b)=>a+b,0).toFixed(9)),openPositions:Object.keys(state.paper.positions||{}).length,cashSol:state.paper.cashSol,portfolioRealizedPnlSol:state.paper.realizedPnlSol},
      trades, tokenPerformance:[...byToken.values()].sort((a,b)=>b.realizedPnlSol-a.realizedPnlSol),
      openPositions:state.paper.positions, scoutAndAgentReport:agentReport,
      relevantEvents:db.available?db.events:state.events.filter(e=>{const at=Date.parse(e.at||'');return Number.isFinite(at)&&at>=start.getTime()&&at<end.getTime();}),
      system:{feedStatus:state.feedStatus,tradeStreamError:state.tradeStreamError,database:databaseStatus(),autoPaperEnabled:Boolean(state.paper.auto?.enabled),autoEntrySkips:state.autoEntrySkips}
    });
  } catch (error) {
    res.status(500).json({error:'Could not build report',message:error.message,database:databaseStatus()});
  }
});

app.post('/api/trade-stream/retry', (_req,res) => {
  if (!process.env.PUMPPORTAL_API_KEY) return res.status(400).json({error:'PUMPPORTAL_API_KEY is not configured.'});
  const socket = globalThis.__pumpPortalSocket;
  if (!socket || socket.readyState === WebSocket.CLOSED) {
    state.tradeStreamError = null;
    watchedMints.clear();
    state.subscribedTokens = 0;
    startPumpPortal();
    return res.json({ok:true,message:'Starting a fresh PumpPortal connection.'});
  }
  state.tradeStreamError = null;
  watchedMints.clear();
  state.subscribedTokens = 0;
  try { socket.close(4000, 'Manual trade-stream reconnect'); } catch (error) {
    return res.status(500).json({error:'Could not reconnect: '+error.message});
  }
  return res.json({ok:true,message:'Reconnecting and resubscribing to discovered tokens.'});
});

function simulateRule(tokens, rule) {
  const trades=[];
  for (const token of tokens) {
    const h=token.priceHistory||[]; let entry=null;
    for (let i=0;i<h.length;i++) {
      const p=h[i].priceSol;
      if (!Number.isFinite(p)||p<=0) continue;
      const window=h.slice(Math.max(0,i-rule.lookback),i);
      if (!entry && window.length>=rule.minSamples) {
        const first=window[0].priceSol, change=first>0?(p/first-1):0;
        const buys=window.filter(x=>x.side==='buy').length, sells=window.filter(x=>x.side==='sell').length;
        const buyPressure=(buys+1)/(sells+1);
        const volume=window.reduce((n,x)=>n+(x.solAmount||0),0);
        if(change>=rule.momentum && buyPressure>=rule.buyPressure && volume>=rule.minVolume) entry={price:p,at:h[i].at,mint:token.mint};
      } else if(entry) {
        const ret=p/entry.price-1;
        const age=Date.parse(h[i].at)-Date.parse(entry.at);
        if(ret>=rule.takeProfit || ret<=-rule.stopLoss || age>=rule.maxHoldMs) {
          trades.push({mint:entry.mint,returnPct:ret*100,entryAt:entry.at,exitAt:h[i].at,reason:ret>=rule.takeProfit?'take-profit':ret<=-rule.stopLoss?'stop-loss':'time-exit'}); entry=null;
        }
      }
    }
  }
  const frictionPct=2.0; // conservative combined fee/slippage assumption for paper research
  for (const trade of trades) trade.netReturnPct=trade.returnPct-frictionPct;
  const wins=trades.filter(t=>t.netReturnPct>0).length;
  const avg=trades.length?trades.reduce((n,t)=>n+t.netReturnPct,0)/trades.length:0;
  const compounded=trades.reduce((n,t)=>n*(1+t.netReturnPct/100),1)-1;
  return {name:rule.name,completedTrades:trades.length,winRatePct:trades.length?wins/trades.length*100:null,averageReturnPct:trades.length?avg:null,compoundedReturnPct:trades.length?compounded*100:null,assumedFrictionPct:frictionPct,tradeSamples:trades.slice(-20),settings:rule};
}
const STRATEGIES=[
 {name:'Fast momentum 1m',lookback:5,minSamples:3,momentum:0.01,buyPressure:1.0,minVolume:0.03,takeProfit:0.12,stopLoss:0.08,maxHoldMs:5*60*1000},
 {name:'Fast momentum 3m',lookback:8,minSamples:4,momentum:0.02,buyPressure:1.2,minVolume:0.05,takeProfit:0.15,stopLoss:0.09,maxHoldMs:3*60*1000},
 {name:'Buy-pressure burst',lookback:8,minSamples:4,momentum:0.005,buyPressure:1.8,minVolume:0.05,takeProfit:0.12,stopLoss:0.08,maxHoldMs:5*60*1000},
 {name:'Volume expansion',lookback:12,minSamples:5,momentum:0.02,buyPressure:1.4,minVolume:0.2,takeProfit:0.18,stopLoss:0.1,maxHoldMs:8*60*1000},
 {name:'Breakout confirmation',lookback:15,minSamples:6,momentum:0.05,buyPressure:1.5,minVolume:0.15,takeProfit:0.2,stopLoss:0.1,maxHoldMs:10*60*1000},
 {name:'Conservative trend',lookback:20,minSamples:8,momentum:0.08,buyPressure:2,minVolume:0.3,takeProfit:0.25,stopLoss:0.1,maxHoldMs:10*60*1000},
 {name:'Early reversal',lookback:8,minSamples:4,momentum:0.005,buyPressure:1.3,minVolume:0.08,takeProfit:0.1,stopLoss:0.07,maxHoldMs:3*60*1000},
 {name:'High-volume continuation',lookback:20,minSamples:8,momentum:0.04,buyPressure:1.7,minVolume:0.5,takeProfit:0.2,stopLoss:0.12,maxHoldMs:15*60*1000},
 {name:'Tight risk momentum',lookback:10,minSamples:5,momentum:0.015,buyPressure:1.3,minVolume:0.05,takeProfit:0.1,stopLoss:0.06,maxHoldMs:4*60*1000}
];
const researchState={lastRunAt:null,nextRunAt:null,runs:0,status:'waiting for samples',candidate:null,consistentlyWinning:false};
function runStrategyResearch(){
  const tokens=[...state.tokens.values()];
  const ranked=STRATEGIES.map(rule=>simulateRule(tokens,rule)).sort((a,b)=>(b.averageReturnPct??-Infinity)-(a.averageReturnPct??-Infinity));
  researchState.lastRunAt=new Date().toISOString(); researchState.nextRunAt=new Date(Date.now()+4*60*1000).toISOString(); researchState.runs++;
  const best=ranked.find(x=>x.completedTrades>=100 && x.winRatePct>=60 && x.averageReturnPct>1.5);
  if(best){
    const r=best.settings;
    // Candidate remains research-only until independently validated.
    researchState.candidate={name:best.name,completedTrades:best.completedTrades,winRatePct:best.winRatePct,averageReturnPct:best.averageReturnPct};
    researchState.status='candidate found; requires out-of-sample forward validation';
    researchState.consistentlyWinning=false;
    // Do not silently change live paper execution rules; candidate is reported for explicit review.
    logEvent('strategy_candidate','Research found a promising paper candidate: '+best.name,researchState.candidate);
    savePaper(state.paper).catch(err=>console.error('DB paper save failed:',err.message));
  } else {
    researchState.status='testing variants; no sufficiently supported winner yet';
    researchState.candidate=ranked[0]&&ranked[0].completedTrades?{name:ranked[0].name,completedTrades:ranked[0].completedTrades,winRatePct:ranked[0].winRatePct,averageReturnPct:ranked[0].averageReturnPct}:null;
    logEvent('strategy_research','4-minute strategy research cycle completed',{runs:researchState.runs,best:researchState.candidate});
  }
}
setTimeout(()=>{runStrategyResearch();setInterval(runStrategyResearch,4*60*1000);},15000);
function runAgents(){
  agentReport = runAgentCycle({ tokens:[...state.tokens.values()], wallets:observedWallets, paper:state.paper, research:researchState });
  logEvent('agent_cycle','Five-agent review completed',{agents:agentReport.agents.map(a=>({name:a.name,status:a.status,summary:a.summary}))});
}
setTimeout(()=>{runAgents();setInterval(runAgents,4*60*1000);},20000);
app.get('/api/agents',(_req,res)=>res.json(agentReport));
app.get('/api/research-playbook',(_req,res)=>res.json(researchContext()));
app.get('/api/lab', (_req,res) => {
 const tokens=[...state.tokens.values()];
 const samples=tokens.reduce((n,t)=>n+(t.priceHistory?.length||0),0);
 const strategies=STRATEGIES.map(rule=>simulateRule(tokens,rule)).sort((a,b)=>(b.averageReturnPct??-Infinity)-(a.averageReturnPct??-Infinity));
 res.json({mode:'paper-research',research:researchState,autoSettings:state.paper.auto,historicalBacktestAvailable:false,notice:'Nine rule variants run every four minutes on forward-observed samples. Returns subtract an assumed 2% combined fee/slippage. This is exploratory, not proof of edge; latency, failed fills and survivorship bias remain.',tokensTracked:tokens.length,priceSamples:samples,strategies,updatedAt:new Date().toISOString()});
});

app.post('/api/analysis/:mint', async (req,res) => {
  const token = state.tokens.get(req.params.mint);
  if (!token) return res.status(404).json({ error:'Token not found in current feed or database' });
  try {
    const onChain = await inspectOnChain(token.mint, token.creator);
    const analysis = await analyseToken(token, onChain);
    if (!analysis.providers.some(p => p.analysis)) return res.status(503).json({ error:'No AI provider returned a valid analysis', providers:analysis.providers });
    token.onChain = onChain;
    token.aiAnalysis = analysis;
    token.aiScore = analysis.combinedScore;
    token.updatedAt = new Date().toISOString();
    saveToken(token).catch(err => console.error('DB token save failed:', err.message));
    logEvent('ai_analysis', 'Dual-model analysis completed: ' + token.name, { mint:token.mint, score:analysis.combinedScore });
    res.json({ token, onChain, analysis });
  } catch (error) { res.status(502).json({ error:'Analysis provider error', message:error.message }); }
});
app.get('/api/providers', (_req,res) => res.json({ openai:{configured:Boolean(process.env.OPENAI_API_KEY),model:process.env.OPENAI_MODEL||'gpt-4.1-mini'}, gemini:{configured:Boolean(process.env.GEMINI_API_KEY),model:process.env.GEMINI_MODEL||'gemini-2.5-flash'}, helius:{configured:Boolean(process.env.HELIUS_API_KEY)}, pumpportal:{configured:true,apiKeyConfigured:Boolean(process.env.PUMPPORTAL_API_KEY),tradeStreamEnabled:Boolean(process.env.PUMPPORTAL_API_KEY),tradeMessages:state.tradeMessages,subscribedTokens:watchedMints.size,status:!process.env.PUMPPORTAL_API_KEY?'API key missing':state.tradeStreamError|| (state.tradeMessages?'Receiving token trades':watchedMints.size?'Subscribed; waiting for first trade':'Waiting for new token subscriptions')}, database:databaseStatus() }));
app.get('*', (_req,res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));
app.listen(PORT, () => console.log(`Pumpfunbot listening on ${PORT}`));
initDatabase().then(async connected => {
  if (!connected) { console.warn('DATABASE_URL not configured; data will remain in memory only.'); return; }
  const snapshot = await loadSnapshot();
  for (const token of snapshot?.tokens || []) state.tokens.set(token.mint, token);
  for (const observation of snapshot?.observations || []) {
    const token = state.tokens.get(observation.mint);
    if (!token || !observation.priceSol || observation.priceSol <= 0) continue;
    token.priceHistory ||= [];
    token.priceHistory.push({at:new Date(observation.at).toISOString(),priceSol:Number(observation.priceSol),side:observation.side,solAmount:Number(observation.solAmount)||0});
    if (observation.wallet) {
      const wallet = observation.wallet;
      const row = observedWallets.get(wallet) || {wallet,trades:0,buys:0,sells:0,tokens:new Set(),firstSeenAt:new Date(observation.at).toISOString(),lastSeenAt:null};
      row.trades++; if(observation.side==='buy') row.buys++; if(observation.side==='sell') row.sells++;
      row.tokens.add(observation.mint); row.lastSeenAt=new Date(observation.at).toISOString(); observedWallets.set(wallet,row);
    }
  }
  for (const token of state.tokens.values()) if(token.priceHistory?.length>2000) token.priceHistory=token.priceHistory.slice(-2000);
  state.events = snapshot?.events || [];
  state.trades = snapshot?.trades || [];
  if (snapshot?.paper) state.paper = { ...state.paper, ...snapshot.paper, auto:{...state.paper.auto,...(snapshot.paper.auto||{}),enabled:false} };
  logEvent('database', 'PostgreSQL connected; persisted state restored', { tokens:state.tokens.size, trades:state.trades.length });
}).catch(error => {
  console.error('PostgreSQL initialization failed:', error.message);
  // Retry automatically so a transient network or cold-start failure does not permanently disable persistence.
  const retryDatabase = async () => {
    try {
      const connected = await initDatabase();
      if (!connected) return;
      const snapshot = await loadSnapshot();
      for (const token of snapshot?.tokens || []) if (!state.tokens.has(token.mint)) state.tokens.set(token.mint, token);
      for (const observation of snapshot?.observations || []) {
        const token=state.tokens.get(observation.mint); if(!token||!observation.priceSol||observation.priceSol<=0) continue;
        token.priceHistory ||= []; token.priceHistory.push({at:new Date(observation.at).toISOString(),priceSol:Number(observation.priceSol),side:observation.side,solAmount:Number(observation.solAmount)||0});
        if(observation.wallet){const w=observation.wallet;const row=observedWallets.get(w)||{wallet:w,trades:0,buys:0,sells:0,tokens:new Set(),firstSeenAt:new Date(observation.at).toISOString(),lastSeenAt:null};row.trades++;if(observation.side==='buy')row.buys++;if(observation.side==='sell')row.sells++;row.tokens.add(observation.mint);row.lastSeenAt=new Date(observation.at).toISOString();observedWallets.set(w,row);}
      }
      for(const token of state.tokens.values()) if(token.priceHistory?.length>2000) token.priceHistory=token.priceHistory.slice(-2000);
      state.events=snapshot?.events||state.events; state.trades=snapshot?.trades||state.trades;
      if(snapshot?.paper) state.paper={...state.paper,...snapshot.paper,auto:{...state.paper.auto,...(snapshot.paper.auto||{}),enabled:false}};
      logEvent('database','PostgreSQL connected after retry; persisted history restored',{tokens:state.tokens.size,observations:snapshot?.observations?.length||0});
    } catch (retryError) {
      console.error('PostgreSQL retry failed:',retryError.message);
      setTimeout(retryDatabase,30000).unref?.();
    }
  };
  setTimeout(retryDatabase,30000).unref?.();
});
