# Pumpfunbot

A crypto-specialised Pump.fun / Solana intelligence dashboard. This first deployable slice provides a live token discovery feed and a paper-trading foundation. It does **not** execute real trades or connect a wallet.

## Current features

- PumpPortal WebSocket connection for new token and migration events.
- In-memory token radar and transparent heuristic signal score.
- Basic session metrics, event log and paper portfolio endpoints.
- Responsive dashboard.
- Health endpoint for Render.

## Run locally

```bash
npm install
cp .env.example .env
npm start
```

Open http://localhost:10000.

## Environment variables

- `PUMPPORTAL_API_KEY`: optional provider key. Follow PumpPortal's current terms and metering requirements.
- `PAPER_STARTING_SOL`: starting simulated cash, defaults to 10 SOL.
- `MAX_TOKENS`: maximum in-memory token cache, defaults to 250.
- `PORT`: HTTP port, defaults to 10000.

## Important limitations of v0.1

- State is in memory and resets on restart/redeploy. Add a managed Postgres database before relying on historical records or persistent paper portfolios.
- A new-token/migration feed does not guarantee trade/price data. The prototype only updates trade counters when compatible trade messages arrive; subscribe to per-token trades only after reviewing provider key, wallet-funding and metering requirements.
- Signal score is a transparent heuristic, not machine learning or financial advice.
- Paper trade endpoints require a usable observed price; they do not simulate fills, slippage, liquidity or fees accurately.
- Real-money execution, wallet signing, AI-driven trades and automated reinvestment are intentionally not implemented.

## Roadmap

1. Persistent Postgres schema for tokens, events, paper orders, fills and portfolio snapshots.
2. Enrich tokens with verified on-chain liquidity, holder concentration, creator history and transaction signals.
3. Add historical ingestion and realistic backtesting including fees, slippage and failed transactions.
4. Add AI research with structured evidence, confidence and risk explanations.
5. Add risk limits and human approval gates.
6. Only after independent testing, consider a separately funded hot wallet with strict limits. Never store a seed phrase or unrestricted private key in source control or frontend code.

## Data provider

PumpPortal realtime API docs: https://pumpportal.fun/data-api/real-time/
