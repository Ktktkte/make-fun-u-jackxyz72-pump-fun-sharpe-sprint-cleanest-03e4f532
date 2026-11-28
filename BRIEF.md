# BRIEF — Pump.fun Sharpe Sprint: Cleanest Paper Bot Wins

Competition: u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532 ($2, places 1–3 pay $1/$0.60/$0.40). Harness pumpfun-replay/v2, capital 10 SOL, max 5 open positions, round trips >= 0.01 SOL on >= 20 distinct mints, max drawdown 50%. Ranked by hourly Sharpe ratio on a 6-hour forward window; prize needs net PnL > 0. Closes Sat 2026-11-28 24:00 WIB.

## Strategy (written fresh in-session, from the kit spec + SDK protocol)

Patient trend-following scalp, built for Sharpe not max PnL: many small steady wins, tight exits, no big swings.

Offline screen on the kit's frozen dev data (128k events, 1,123 mints) showed:
- Coins rise fast in their first ~20 trades (median +24% trade 1→20) then go flat; buying the early pump loses because most coins are rugs that die within a few trades, and no early feature (volume, distinct buyers, buy ratio) predicts survival.
- What works best is WAITING: only enter a coin that survived to ~20 trades AND is still climbing steadily (price above its price 3 trades ago, which is above its price 6 trades ago). Then exit fast.
- Entry: trades 20–22 (small window so a slippage-rejected buy can retry), trend filter as above, real reserve big enough for a >= 0.01 SOL buy under the 1%-of-real-reserve cap. Fixed 0.05 SOL, max 5 open.
- Exit: take profit +20%, stop loss −3%, trailing stop 5% off peak, max hold 60 trades. Sells the whole position.
- Grade-local (dev, process driver): net PnL −0.168 SOL, Sharpe −0.32, win rate 27%, 120 round trips / 120 distinct mints, max drawdown 1.9%, guardrails compliant. The dev window is 24 hours, so ~30 round trips per 6-hour window — above the 20-mint guardrail bar with margin. (A two-tier variant with extra entries at trades 35–40 graded worse: −0.228 SOL, Sharpe −0.49, so it was dropped; the screen's finer distinctions turned out to be noise.)
- Prices are fixed-point bigints (virtual quote * 1e12 / virtual token), never floats. Per-mint price history is kept from the TradeEvents themselves (one price per trade) for the trend check. Pure function of batches: no clock, no env, no Math.random — the two graded runs agree byte for byte.
- Wire: agent-fun/replay/v2 over stdin/stdout (hello, batch, done), one reply per batch, via the kit's own SDK shim copied byte-identical to vendor/makefun-bot.ts. Orders decided on slot s fill at s+2.

## Files

- main.ts — entrypoint, wires runBot + strategy.
- strategy.ts — the strategy (all logic, written in-session).
- vendor/makefun-bot.ts — kit SDK shim, byte-identical copy (excluded from authorship counts).
- README.md — three live make.fun badges + bounty link (verbatim template).
- LICENSE — MIT, SPDX first line.

## Verification

- /tmp-cwd test: cd /tmp && MAKEFUN_OUTPUT_DIR=/tmp/<out> node <entry>/main.ts (protocol bot reads stdin; exit path checked via grade-local).
- grade-local --kit <kit> --bot <repo> --driver process (Docker unavailable on this VM), then --stress if dev score is positive.
- Dev result: net PnL −0.168 SOL (below the > 0 prize bar — the dev window's gross edge is ~zero and fees eat it), 120 distinct mints (>= 20), drawdown 1.9% (<= 50%). Submitted as a compliant, ranked entry; the final 6h window is a fresh draw.
