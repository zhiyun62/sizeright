# SizeRight — Solana Position Sizing & Risk Planner

SizeRight helps Solana traders answer the question that actually decides survival:
**"How big can this trade be, given my stop?"** Pick a Solana-ecosystem token, see its
realised volatility from live CoinGecko data, enter account size / risk % / stop distance,
and get a risk-based position size, a volatility-derived leverage cap, a 40/30/30
take-profit ladder, a fee-and-slippage-aware MA-crossover sanity backtest, and a live
Solana network execution check — plus a one-click Markdown trade plan you can paste into
your journal.

Built during the CoinGecko × Superteam **Long Tail** hackathon, Trading & Financial
Markets track. It is a planning tool only: no orders, no wallet connection, no signing,
and nothing here is financial advice.

## Screenshots

![Token volatility and sizing](screenshots/1-volatility-sizing.png)
![TP/SL ladder and leverage cap](screenshots/2-ladder-risk.png)
![Backtest and Solana execution check](screenshots/3-backtest-network.png)

_Screenshots use clearly labelled demo data; the live app shows a LIVE / CACHED / DEMO
badge so you always know which mode you are in._

## Setup

No build step, no dependencies.

```bash
git clone <this-repo>
cd <repo>
python3 -m http.server 8000
# open http://localhost:8000
```

Opening `index.html` directly also works in most browsers. An optional CoinGecko demo
API key can be pasted into the app's "Optional CoinGecko demo key" box; it is stored
only in your browser's localStorage and sent only to CoinGecko. See `.env.example` —
no key is required, and no real key is ever committed.

## How Coingecko API is used

- `GET /api/v3/coins/markets?vs_currency=usd&category=solana-ecosystem&order=market_cap_desc&per_page=50&sparkline=true&price_change_percentage=24h`
  drives the whole product: the token picker (price, market cap, 24h volume/change),
  the 7-day hourly sparkline behind the chart, and every derived number —
  realised volatility (stdev of hourly log returns, scaled to daily/annualised),
  worst hour, 7-day max drawdown, the suggested stop (1.5 × daily vol), the leverage
  cap (a 3-sigma day should not reach liquidation), and the MA-crossover backtest.
- Responses are cached in localStorage for 5 minutes to respect public rate limits.
  If the API is unreachable or rate-limited, the app falls back to the last cache, then
  to clearly labelled demo data — the badge always says LIVE, CACHED or DEMO.
- Market data is attributed to CoinGecko in the UI and footer wherever it is shown.

## How Solana is used

- Live network state from the Solana public RPC (`api.mainnet-beta.solana.com`),
  read-only: `getRecentPerformanceSamples` for current TPS and `getEpochInfo` for
  slot/epoch progress. TPS feeds a plain-language execution hint (congestion →
  slippage tolerance / order splitting / priority fees).
- Optional read-only wallet check: paste any Solana address and `getBalance` returns
  its SOL balance, valued at the CoinGecko SOL price. No wallet connection, no
  signature, no transaction is ever requested.
- The token universe itself is the Solana ecosystem category, so sizing decisions are
  made on the assets a Solana trader actually trades.

## The maths (so judges can check every number)

- Risk budget = account × risk%. Position size = risk budget ÷ stop fraction.
  Example: $10,000 account, 1% risk, 8% stop → $100 risk → $1,250 position.
- Daily volatility = stdev(hourly log returns over 7d) × √24.
- Suggested stop = 1.5 × daily volatility (clamped 1–60%).
- Leverage cap = 1 ÷ (3 × daily volatility), clamped 1–20x.
- Ladder: TP1/TP2/TP3 at +1R/+2R/+3R closing 40/30/30%; stop at −1R.
- Backtest: long/flat fast-vs-slow MA crossover on the 7-day hourly sparkline,
  charging fee + slippage (bps) on every switch, reported next to buy-and-hold with
  max drawdown. ~168 points is a tiny, single-regime sample — the UI says so, and no
  profit is promised or implied.

## Honest limitations

- Public CoinGecko endpoints are rate-limited; heavy use may show CACHED or DEMO mode.
- Sparkline data is hourly closes, not tick/OHLCV: volatility and backtest numbers are
  approximations, and gaps/liquidation wicks inside an hour are invisible.
- The backtest ignores funding, borrow costs and partial fills.

## AI disclosure

This project was built with AI assistance (code, copy and demo assets), directed and
reviewed by the entrant. All formulas are documented above and in `app.js`; demo data
is labelled as demo wherever it appears.
