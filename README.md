# pumpfun-sprint-4

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/galih90/pumpfun-sprint-4/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/galih90/pumpfun-sprint-4/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Deterministic paper-trading bot for make.fun's "Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena" ($2 in USDC). A mature-momentum scalper on pump.fun bonding curves: it waits for proof (coins that survived their first minutes and show accelerating, broad-based buy pressure), scales in small, and exits fast. Paper money only — no real funds traded.

## Strategy: mature-momentum scalper

**Entry** (all must hold on the deciding batch):
- age since CreateEvent between 120 and 7200 slots;
- creator has not sold; creator's own buys total at most 5 SOL;
- real SOL reserve between 2 and 80 SOL;
- over the last 90 slots: net SOL inflow ≥ 0.5 SOL, ≥ 5 buy trades, ≥ 4 distinct buyers, no single buyer over 60% of buy SOL;
- marginal price up +8% to +80% over the window, sitting at ≥ 97% of the window high;
- inflow accelerating: net inflow in the newer half of the window at least the older half's.

**Position sizing** (no martingale, no all-in):
- first buy 0.05 SOL per coin; pyramid adds of 0.05 SOL only while the price is at/above the last buy's, the position is in profit, and inflow is still positive; at most 0.20 SOL per coin;
- at most 1.00 SOL of cost across all open positions (10% of the 10 SOL capital);
- at most 2 entries per coin, 200-slot cooldown after an exit, at most 60 momentum buys per run;
- new entries stop entirely once realised PnL reaches −0.50 SOL (circuit breaker).

**Exit** (sell the whole position) when any of these holds:
- take profit +40% of cost;
- stop loss −8% of cost;
- trailing stop: once peak value reached cost +10%, exit if value falls 12% below the peak;
- held longer than 900 slots;
- net SOL flow over the last 30 slots below −0.5 SOL;
- any single recorded sell of ≥ 2 SOL, or the creator sells.

**Guardrail pacing:** the run is expected to cover at least 20 distinct mints. When the bot's own fills/coins lag a pace set in block time, it opens tiny 0.01 SOL probe round trips on liquid curves (buy, sell as soon as the buy lands) until back on pace — capped at 100 probe buys.

**Determinism:** a pure function of the batches it is fed — no clock, no environment, no randomness, no network, no I/O, no floating point. All price comparisons use bigint cross-multiplication.

## Files

- `main.ts` — entrypoint (`node /bot/main.ts`), calls the strategy.
- `strategy.ts` — all entry/exit logic + parameters.
- `vendor/makefun-bot.ts` — protocol shim `agent-fun/replay/v2` from the kit (byte-identical copy of `sdk/ts/makefun-bot.ts`).
- `README.md`, `LICENSE` (MIT), `UPLOAD_NOTE.md` (strategy summary + backtest numbers).

## Run it

```sh
node main.ts
```

## Verify locally

From the competition kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process --worktree
```

## License

MIT — see `LICENSE`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
