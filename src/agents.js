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
  const walletReport=walletAgent(wallets);
  const eligible=traderReport.findings.filter(x=>x.decision==='PAPER_WATCH');
  const director={
    name:'Strategy Director',
    status:'active',
    summary:eligible.length?'Review '+eligible.length+' paper-watch setup(s); no strategy activation until independent validation.':'No setup currently clears the paper-watch filter; continue collecting observations.',
    decision:eligible.length?'REVIEW_PAPER_CANDIDATES':'CONTINUE_OBSERVATION',
    guardrails:researchContext().guardrails,
    researchStatus:research.status||'not_started',
    candidate:research.candidate||null
  };
  return {updatedAt:new Date().toISOString(),cycleMinutes:4,agents:[researchReport,traderReport,riskReport,walletReport,director],mode:'paper-only'};
}
