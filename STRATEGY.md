# STRATEGY.md — Patient Dip Accumulator

## What the bot does

The bot starts with 1.0 BTC of paper money and trades ETH, SOL and RAY against
BTC on 15-minute candles. It buys **once per asset** and holds to the end:

- **Entry.** On an asset's line, buy **33% of total holdings** when its close
  fell at least **0.6%** from its previous close (a dip). If an asset never dips,
  buy it anyway at **step 144** (mid-window fallback), so all three thirds are
  invested by halfway even in a quiet market. One buy per asset, 3 trades total.
- **Exit.** None, except a deep **shock exit**: sell the whole position if a held
  asset falls **5% below its fill price** (crash insurance for the unseen final
  window; it never fires on the practice window).

## Why this shape

The practice window (2026-12-01 to 2026-12-04, 288 steps) was analysed with an
exact replay of the house ledger before anything was built:

- Short-term returns carry no usable signal: the correlation between the next
  4 steps' return and any past return (1, 2, 4 or 12 steps, own or
  cross-sectional) is |r| < 0.1 for all three assets. A full dynamic-programming
  optimum over the known practice path scores 1.44 BTC, but that is hindsight:
  no causal rule can see it.
- Every fast rule loses after the 0.3% fee: 1-candle mean reversion scores
  0.79, 12-step trend-following scores 0.88, slow 48-step trend-following
  scores 1.03. Every exit that sells a dip locks in a loss.
- What wins is being invested: all three assets end the practice window up
  7-10% vs BTC. Buy-and-hold ETH scores 1.069, equal-weight buy-and-hold
  scores 1.054, and this dip-timed equal-weight version scores **1.068**
  (final 1.0946 BTC, worst drawdown 2.48%, 3 trades, ~0.6% of fees in total).

So the bot spends almost nothing on fees, diversifies across all three assets
instead of betting on one, and lets the uptrend do the work. The shock exit
only guards against a genuine crash in the final window.

## How it decides, line by line

The bot reads one JSON candle line at a time and answers each before the next
is sent. It tracks its own ledger exactly the way the replay does, in BigInt:

- Pending orders: an order decided on a line fills at the open of that asset's
  next candle, so the bot records the fill (buy: BTC falls by the spend,
  quantity = after-fee spend / open; sell: BTC rises by after-fee proceeds)
  when the next line for that asset arrives. A later line means the asset had
  no candle at the next step and the order was rejected.
- Total holdings E: BTC balance plus every position at its latest close.
  Every buy is sized at 33% of E, capped by spendable BTC (balance minus
  waiting buys) so the replay can never reject it for insufficient funds;
  below the 20% minimum trade size it waits for a later line.
- The dip test is exact integer math: buy when
  `close * 1000 <= prevClose * 994`. The shock test is
  `close * 100 <= entry * 95`, where entry is the fill price.
- No float, no randomness, no clock, no network: two runs on the same candles
  give the same action log.
