# Asta Band-Step Scalper — BTC scalp race (btc-race-4h-20261201-1000)

Volatility-adaptive dip-buying scalper with armed trailing take-profit, plus
minimum-notional micro-rebalances that keep the 20-trades-per-block guardrail.
Long only, no leverage, deterministic (no clock, no Math.random, no network).

## Strategy

- **Alpha lots**: after an exit the anchor drifts toward the 36-bar slow EMA.
  A buy fires when the close dips at least max(25 bps, 5.5x realized vol)
  below the anchor (or below the last lot's price), sized 24% of equity,
  growing +24% per open lot up to 96%, capped at 98% deployed, min 2 bars
  between alpha buys.
- **Alpha exit**: a lot arms once its gain clears max(round-trip cost + 6 bps,
  sell-step x decay). Once armed it sells on a trailing drop of
  max(22 bps, 4x realized vol) from its peak.
- **Micro lots**: per 240-bar block the bot targets 20 trades; when behind pace
  it buys a ~$100.50 micro lot and sells at +16 bps, on a small uptick, or
  urgently near the block end.

## Results (dev window, `grade-local --driver process`)

- **Net PnL +11.45 USDC** (return +1.15%), 120 trades, win rate 30.0%,
  max drawdown 2.62%, exposure 47.4%, 0 rejected, guardrails met.
- At 2x fees net PnL +4.05 USDC (still positive).
- Dev gate (net PnL > 0): PASSED.

Parameter sweep on the dev window (all `--driver process`): baseline
12/12/48 lots +$8.95; 16/16/64 +$11.28; 20/20/80 +$11.40; **24/24/96
+$11.45** (chosen); looser trailing (30/5.0) +$8.42; wider buy step
(30 bps) +$5.09; higher arming edge (10 bps) +$9.57.

## Layout

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1` via the SDK shim)
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit SDK shim
