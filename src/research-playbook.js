// Evidence-informed Pump.fun research playbook.
// These are hypotheses and defensive filters, not claims of profitability.
// Sources are recorded for provenance; the bot must validate them on its own forward data.
export const RESEARCH_PLAYBOOK = {
  version: 1,
  updatedAt: '2026-12-17',
  principles: [
    {id:'base-rate',title:'Respect the launch base rate',rule:'Do not treat graduation or large upside as the default outcome. Require evidence before entry.',botAction:'Use a reject/observe-first funnel; score confidence separately from upside.',evidence:'A 2026 launch-forensics preprint estimated about 1.15% graduation and about 2.4 in 10,000 launches reaching a $1M peak; estimates depend on cohort and peak definition.'},
    {id:'momentum-confirmation',title:'Wait for confirmation, not the first print',rule:'Evaluate time-spread price and trade samples; avoid buying a token solely because it just launched.',botAction:'Require at least 8 observations over 20 seconds, positive momentum, buy pressure and minimum observed volume. Cap chase momentum.',evidence:'This is a testable execution hypothesis, not a proven edge. Fast early access is competitive and can be dominated by automated wallets.'},
    {id:'wash-trading',title:'Discount suspicious volume',rule:'High transaction count or volume alone is not proof of organic demand.',botAction:'When transaction signatures, wallet identities and transfer links are available, flag repeated round trips, common funding and tightly coordinated trades.',evidence:'A 2026 ACM CCS study of 15M launches documents wash trading, creator obfuscation, coordinated sells, copycats and social manipulation.'},
    {id:'creator-concentration',title:'Treat creator and early-wallet concentration as risk',rule:'A launch can show strong buying while inventory remains concentrated in insiders or linked wallets.',botAction:'Add creator holdings, first-block buyers, shared funders and top-holder concentration to the pre-entry risk gate when data is available.',evidence:'Academic studies describe creator-controlled rat wallets and sniper wallets; wallet clusters can disguise common control.'},
    {id:'avoid-dip-catch',title:'Do not assume a large dip will bounce',rule:'A large drawdown is not itself a buy signal.',botAction:'No automatic dip-buying rule; require a fresh reversal plus sustained independent demand and validate after fees.',evidence:'A 2026 study of post-graduation dip rules reported frequent further downside and negative average returns after fees.'},
    {id:'wallet-copy',title:'Do not copy leaderboards blindly',rule:"A wallet's visible wins may omit losses, unsold inventory, funding links, fees or selection bias.",botAction:'Track full observed history, realized and unrealized P&L, sample size, wallet age and linked wallets before any copy hypothesis.',evidence:'A 2026 dataset analysis found most tested post-graduation approaches lost on average; leaderboard copying was not a robust shortcut.'},
    {id:'regime-change',title:'Recalibrate by market regime',rule:'Platform fee changes, migration mechanics and crowding alter the signal distribution.',botAction:'Tag every sample with date, lifecycle phase and fee regime; never pool regimes without testing stability.',evidence:'Recent 2026 reporting measured a sharp change in block-zero buying after a Pump.fun fee change.'},
    {id:'execution-friction',title:'Model realistic fills and costs',rule:'A signal is not profitable unless its fills survive fees, slippage, latency and failed transactions.',botAction:'Store quote/observed price, decision time, next executable trade, adverse excursion and fee assumptions; run sensitivity tests.',evidence:'Backtests based on idealized prices can overstate performance, particularly in thin, fast markets.'}
  ],
  experiments: [
    {id:'delayed-confirmation',name:'Delayed momentum confirmation',entry:'8+ trades over >=20 seconds; momentum +2% to +12%; buy/sell count ratio >=1.8; observed sample volume >=0.08 SOL.',exit:'Compare fixed 8%, 12%, 15% targets; 6%, 10%, 12% stops; 2, 5, 10 minute timeouts.',status:'research_only'},
    {id:'organic-flow',name:'Organic-flow filter',entry:'Momentum signal plus low suspicious round-trip rate, no creator/linked-wallet sell cluster and broad independent buyer participation.',exit:'Same exits as delayed-confirmation; requires wallet-level trade and transfer data.',status:'blocked_missing_data'},
    {id:'post-migration',name:'Post-migration continuation',entry:'Do not buy the migration event. Wait for post-migration price discovery, non-concentrated flow and a second confirmation window.',exit:'Compare volatility-aware stops and timeouts with pool-aware slippage.',status:'blocked_missing_pool_data'}
  ],
  guardrails: [
    'Paper trading only; no signing or real-money orders.',
    'Never promote a strategy based on in-sample average return alone.',
    'Require at least 100 completed paper observations, positive net expectancy after cost sensitivity, and a separate forward holdout.',
    'Report median return, win rate, expectancy, profit factor, max drawdown, tail loss, sample count and per-regime performance.',
    'Use chronological splits by token launch time; keep all observations for a token in one split to prevent leakage.',
    'Mark missing creator, holder, bundle, wallet-link and pool data as unknown, never as safe.',
    'Persist raw observations and decisions so results survive redeploys.'
  ]
};

export function researchContext() {
  return {
    version: RESEARCH_PLAYBOOK.version,
    principles: RESEARCH_PLAYBOOK.principles,
    experiments: RESEARCH_PLAYBOOK.experiments,
    guardrails: RESEARCH_PLAYBOOK.guardrails
  };
}
