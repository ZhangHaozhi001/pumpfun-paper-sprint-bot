// Entry point for the Six-Hour Pump.fun Paper Trading Sprint bot.
// Thin wrapper: the trading logic lives in strategy.ts, the wire protocol in
// the vendored kit shim (vendor/makefun-bot.ts).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
