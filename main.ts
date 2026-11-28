// Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins.
// Entrypoint: speaks agent-fun/replay/v2 on stdin/stdout via the kit's
// shim (vendor/makefun-bot.ts) and hands every batch to the momentum
// scalp strategy in strategy.ts. No files read, no network, no clock,
// no randomness: the two graded executions agree byte for byte.
import { runBot } from "./vendor/makefun-bot.ts";
import { createSharpeBot } from "./strategy.ts";

await runBot(createSharpeBot());
