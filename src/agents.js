import { researchContext } from './research-playbook.js';
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const finite = n => Number.isFinite(Number(n)) ? Number(n) : null;

function researchAgent(tokens) {
  const ranked = [...tokens].map(t => {
    const buys = Number(t.buyCount || 0), sells = Number(t.sellCount || 0);
    const volume = Number(t.volumeSol || 0);
    const pricePoints = t.priceHistory?.length || 0;
    const pressure = (buys + 1) / (sells + 1);
    const score = clamp(Number(t.score || 0) + Math.min(15, volume * 2) + Math.min(10, Math.max(0, pressure - 1) * 5), 0, 100);
    return { mint:t.mint, name:t.name, score:Math.round(score), buys, sells, volumeSol:Number(volume.toFixed(4)), pricePoints, buyPressure:Number(pressure.toFixed(2)) };
  }).sort((a,b)=>b.score-a.score).slice(0,5);
  return { name:'Research Agent', status:tokens.length?'active':'waiting_for_data', summary:tokens.length? 'Ranked current-session launches using observed activity, volume and price-history depth.':'No token observations yet.', findings:ranked, playbook:researchContext(), limitations:['Current-session data only','No historical launch archive','Research playbook is hypotheses, not a trained predictive model'] };
}

function traderAgent(tokens) {
  const signals=[];
  for (const t of tokens) {
    const h=(t.priceHistory||[]).slice(-12);
    if(h.length<8) continue;
    const span=Date.parse(h.at(-1).at)-Date.parse(h[0].at);
    const first=finite(h[0].priceSol), last=finite(t.lastPriceSol);
    if(!first||!last||first<=0||span<20000) continue;
    const momentum=(last/first-1)*100;
    const buys=h.filter(x=>x.side==='buy').length, sells=h.filter(x=>x.side==='sell').length;
    const pressure=(buys+1)/(sells+1);
    const volume=h.reduce((n,x)=>n+(finite(x.solAmount)||0),0);
    const pass=momentum>=2&&momentum<=15&&pressure>=1.8&&volume>=0.08;
    signals.push({mint:t.mint,name:t.name,decision:pass?'PAPER_WATCH':'NO_ENTRY',momentumPct:Number(momentum.toFixed(2)),buyPressure:Number(pressure.toFixed(2)),windowVolumeSol:Number(volume.toFixed(4)),samples:h.length});
  }
  signals.sort((a,b)=>(b.momentumPct||0)-(a.momentumPct||0));
  return {name:'Trader Agent',status:signals.length?'active':'waiting_for_samples',summary:signals.length?signals.filter(x=>x.decision==='PAPER_WATCH').length+' setups meet the current paper-entry filter.':'Insufficient time-spread trade samples for entry evaluation.',findings:signals.slice(0,8),experiments:researchContext().experiments,limitations:['Signals are observations, not orders','No live execution or wallet signing','Current feed lacks reliable wallet-link, creator concentration and pool-level slippage features']};
}


function trendAgent(tokens) {
  const now=Date.now();
  const windows=[30,60,300];
  const metrics=(t,seconds)=>{
    const h=(t.priceHistory||[]).filter(x=>Number.isFinite(Date.parse(x.at))&&finite(x.priceSol)>0&&now-Date.parse(x.at)<=seconds*1000);
    if(h.length<3) return {samples:h.length,returnPct:null,buyPressure:null,netFlowSol:null};
    const first=finite(h[0].priceSol),last=finite(h.at(-1).priceSol);
    const buys=h.filter(x=>x.side==='buy'),sells=h.filter(x=>x.side==='sell');
    const buySol=buys.reduce((n,x)=>n+(finite(x.solAmount)||0),0);
    const sellSol=sells.reduce((n,x)=>n+(finite(x.solAmount)||0),0);
    return {samples:h.length,returnPct:first>0?Number(((last/first-1)*100).toFixed(2)):null,buyPressure:Number(((buys.length+1)/(sells.length+1)).toFixed(2)),netFlowSol:Number((buySol-sellSol).toFixed(4))};
  };
  const rows=[];
  for(const t of tokens){
    const m30=metrics(t,30),m60=metrics(t,60),m300=metrics(t,300);
    if(m60.samples<5) continue;
    const valid=[m30,m60,m300].filter(x=>x.returnPct!==null);
    const aligned=valid.length>=2&&valid.every(x=>x.returnPct>0);
    const negative=valid.length>=2&&valid.every(x=>x.returnPct<0);
    const flow=m60.netFlowSol??0,pressure=m60.buyPressure??1;
    const bullish=aligned&&flow>0&&pressure>1.15;
    const bearish=negative&&(flow<0||pressure<0.9);
    const label=bullish?'UPTREND':bearish?'DOWNTREND':'MIXED';
    const sampleScore=clamp(Math.round((m60.samples/12)*40),0,40);
    const agreementScore=aligned||negative?30:10;
    const flowScore=flow>0&&pressure>1.15?30:flow<0&&pressure<0.9?0:10;
    const confidence=clamp(sampleScore+agreementScore+flowScore,0,100);
    rows.push({mint:t.mint,name:t.name,trend:label,confidence,return30sPct:m30.returnPct,return1mPct:m60.returnPct,return5mPct:m300.returnPct,buyPressure1m:m60.buyPressure,netFlow1mSol:m60.netFlowSol,samples1m:m60.samples,warning:label==='UPTREND'&&m300.samples<5?'Short-lived trend; 5-minute confirmation unavailable':null});
  }
  rows.sort((a,b)=>b.confidence-a.confidence);
  const up=rows.filter(x=>x.trend==='UPTREND').length,down=rows.filter(x=>x.trend==='DOWNTREND').length;
  return {name:'Trend Intelligence Agent',status:rows.length?'active':'waiting_for_samples',summary:rows.length?up+' uptrends, '+down+' downtrends and '+(rows.length-up-down)+' mixed trends detected from rolling trade windows.':'Not enough time-spread price samples to classify trends.',findings:rows.slice(0,12),method:'30s/1m/5m returns, rolling buy/sell pressure and observed SOL net flow. Confidence measures data agreement, not probability of profit.',limitations:['Only current in-memory price history is used','A one-second sampled price series is not an executable quote','Wallet independence, linked buyers, reserves and slippage are not yet included','Trend labels are descriptive and must not trigger trades alone']};
}

function riskAgent(tokens, paper) {
  const flags=[];
  for(const t of tokens){
    const buys=Number(t.buyCount||0), sells=Number(t.sellCount||0);
    if(sells>buys) flags.push({mint:t.mint,name:t.name,level:'high',reason:'Observed sells exceed buys'});
    if(Number(t.volumeSol||0)<0.08) flags.push({mint:t.mint,name:t.name,level:'medium',reason:'Observed volume below current paper-entry minimum'});
    if(!t.creator) flags.push({mint:t.mint,name:t.name,level:'unknown',reason:'Creator identity unavailable'});
    const concentration=finite(t.onChain?.topHolderConcentrationAmongLargest);
    if(concentration!==null&&concentration>0.5) flags.push({mint:t.mint,name:t.name,level:'high',reason:'Largest-holder concentration signal exceeds 50% of measured largest-account balances'});
  }
  return {name:'Risk Agent',status:tokens.length?'active':'waiting_for_data',summary:flags.length+' risk flags across '+tokens.length+' observed tokens; '+Object.keys(paper?.positions||{}).length+' paper positions open.',findings:flags.slice(0,15),limitations:['Holder concentration is only available after an on-chain check','Largest-account sample is not a full ownership map']};
}

function walletAgent(wallets) {
  const list=[...wallets.values()].map(w=>({...w,winRatePct:w.closed?Number((w.wins/w.closed*100).toFixed(1)):null})).sort((a,b)=>b.trades-a.trades).slice(0,10);
  return {name:'Wallet Intelligence Agent',status:list.length?'observing':'waiting_for_trade_wallets',summary:list.length?'Observing '+wallets.size+' wallets from trade messages already received.':'No trader wallet observations recorded yet.',findings:list,limitations:['Only wallets visible in subscribed token trades','No historical wallet performance','No additional account subscriptions are started automatically']};
}

export function runAgentCycle({tokens=[],wallets=new Map(),paper={},research={}}={}) {
  const researchReport=researchAgent(tokens);
  const traderReport=traderAgent(tokens);
  const riskReport=riskAgent(tokens,paper);
  const trendReport=trendAgent(tokens);
  const walletReport=walletAgent(wallets);
  const eligible=traderReport.findings.filter(x=>x.decision==='PAPER_WATCH');
  const strongTrends=trendReport.findings.filter(x=>x.trend==='UPTREND'&&x.confidence>=65);
  const director={
    name:'Strategy Director',
    status:'active',
    summary:eligible.length?'Review '+eligible.length+' paper-watch setup(s); '+strongTrends.length+' show aligned upward trends. No strategy activation until independent validation.':strongTrends.length?strongTrends.length+' upward trends detected, but no setup clears the entry filter; continue observing.':'No validated setup; continue observing market trends.',
    decision:eligible.length?'REVIEW_PAPER_CANDIDATES':strongTrends.length?'MONITOR_UPTRENDS':'CONTINUE_OBSERVATION',
    trendSummary:{uptrends:strongTrends.length,top:strongTrends.slice(0,5)},
    guardrails:researchContext().guardrails,
    researchStatus:research.status||'not_started',
    candidate:research.candidate||null
  };
  return {updatedAt:new Date().toISOString(),cycleMinutes:4,agents:[researchReport,traderReport,trendReport,riskReport,walletReport,director],mode:'paper-only'};
}
