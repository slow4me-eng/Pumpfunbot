const timeout = (ms) => AbortSignal.timeout(ms);

async function jsonOrText(response) {
  const text = await response.text();
  try { return JSON.parse(text); } catch { return { raw: text.slice(0, 1000) }; }
}

export async function inspectOnChain(mint, creator) {
  const key = process.env.HELIUS_API_KEY;
  if (!key || !mint) return { enabled: false, reason: 'Helius key not configured' };
  const endpoint = `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(key)}`;
  const call = async (method, params) => {
    const r = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: timeout(10000) });
    const data = await jsonOrText(r);
    if (!r.ok || data.error) throw new Error(data.error?.message || `Helius HTTP ${r.status}`);
    return data.result;
  };
  try {
    const [supply, largest, creatorBalance] = await Promise.all([
      call('getTokenSupply', [mint]),
      call('getTokenLargestAccounts', [mint]),
      creator ? call('getBalance', [creator]) : Promise.resolve(null)
    ]);
    const accounts = largest?.value || [];
    const amounts = accounts.map(x => Number(x.uiAmount || 0)).filter(Number.isFinite);
    const total = amounts.reduce((a,b)=>a+b,0);
    const top10Share = total > 0 ? amounts.slice(0,10).reduce((a,b)=>a+b,0)/total : null;
    return {
      enabled: true,
      supply: supply?.value?.uiAmount ?? null,
      decimals: supply?.value?.decimals ?? null,
      largestHolderAccounts: accounts.length,
      topHolderConcentrationAmongLargest: top10Share,
      creatorSolBalance: creatorBalance?.value != null ? creatorBalance.value / 1e9 : null,
      checkedAt: new Date().toISOString()
    };
  } catch (error) {
    return { enabled: true, error: error.message, checkedAt: new Date().toISOString() };
  }
}

async function openAI(prompt) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return { provider: 'openai', configured: false };
  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || 'gpt-4.1-mini',
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'You are a cautious Solana token launch risk analyst. Never claim certainty or predict guaranteed returns. Return JSON with keys: score (0-100), verdict (AVOID/WATCH/RESEARCH), risks (array), positives (array), rationale (string). A higher score means stronger observable setup, not expected profit. Flag missing evidence explicitly.' },
        { role: 'user', content: prompt }
      ]
    }),
    signal: timeout(20000)
  });
  const data = await jsonOrText(response);
  if (!response.ok) throw new Error(data.error?.message || `OpenAI HTTP ${response.status}`);
  const raw = data.choices?.[0]?.message?.content || '{}';
  return { provider: 'openai', configured: true, model: data.model, analysis: JSON.parse(raw) };
}

async function gemini(prompt) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { provider: 'gemini', configured: false };
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: 'You are a cautious Solana token launch risk analyst. Never claim certainty or predict guaranteed returns. Return only JSON with keys: score (0-100), verdict (AVOID/WATCH/RESEARCH), risks (array), positives (array), rationale (string). A higher score means stronger observable setup, not expected profit. Flag missing evidence explicitly.' }] },
      generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
      contents: [{ role: 'user', parts: [{ text: prompt }] }]
    }),
    signal: timeout(20000)
  });
  const data = await jsonOrText(response);
  if (!response.ok) throw new Error(data.error?.message || `Gemini HTTP ${response.status}`);
  const raw = data.candidates?.[0]?.content?.parts?.map(p=>p.text||'').join('') || '{}';
  return { provider: 'gemini', configured: true, model, analysis: JSON.parse(raw) };
}

export async function analyseToken(token, onChain = null) {
  const prompt = JSON.stringify({ token: {
    name: token.name, symbol: token.symbol, mint: token.mint, creator: token.creator,
    marketCapSol: token.marketCapSol, buyCount: token.buyCount, sellCount: token.sellCount,
    volumeSol: token.volumeSol, lastPriceSol: token.lastPriceSol, ageSeconds: token.createdAt ? Math.max(0, (Date.now()-Date.parse(token.createdAt))/1000) : null,
    heuristicScore: token.score, heuristicReasons: token.reasons
  }, onChain }, null, 2);
  const settled = await Promise.allSettled([openAI(prompt), gemini(prompt)]);
  const results = settled.map((r,i) => r.status === 'fulfilled' ? r.value : ({ provider: i===0?'openai':'gemini', configured: Boolean(i===0?process.env.OPENAI_API_KEY:process.env.GEMINI_API_KEY), error: r.reason?.message || 'Analysis failed' }));
  const valid = results.filter(x => x.analysis && Number.isFinite(Number(x.analysis.score)));
  const avg = valid.length ? valid.reduce((s,x)=>s+Math.max(0,Math.min(100,Number(x.analysis.score))),0)/valid.length : null;
  const verdicts = valid.map(x=>x.analysis.verdict);
  return {
    providers: results,
    combinedScore: avg == null ? null : Math.round(avg),
    agreement: verdicts.length > 1 ? verdicts[0] === verdicts[1] : null,
    analyzedAt: new Date().toISOString()
  };
}
