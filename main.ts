// Pump.fun 6H Paper Sprint — mature-momentum scalper.
// Entrypoint: run by the grader as `node /bot/main.ts`.
// Strategy lives in strategy.ts; the protocol shim is vendored at vendor/makefun-bot.ts
// (a byte-identical copy of the kit's sdk/ts/makefun-bot.ts).

import { runBot } from "./vendor/makefun-bot.ts";
import { createStrategy, DEFAULT_PARAMS } from "./strategy.ts";

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
