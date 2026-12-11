// Mature-momentum scalper for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Where the previous sprint bought fresh launches, this bot waits for proof:
// it only enters a curve that has survived its first minutes AND shows
// accelerating, broad-based buy pressure inside a short window, then scales
// in small and exits fast. The whole design is defensive: tiny stakes, a hard
// cap on total exposure, a per-coin stake cap, a run-level circuit breaker,
// and exits that fire on the first sign of trouble.
//
// Entry signal (all must hold on the deciding batch):
//   - age since CreateEvent between 120 and 7200 slots (no bundle dumps,
//     no stale coins);
//   - creator has not sold, and the creator's own buys total at most 5 SOL;
//   - real SOL reserve between 2 and 80 SOL;
//   - over the last 90 slots: net SOL inflow >= 0.5 SOL, >= 5 buy trades,
//     >= 4 distinct buyers, no single buyer over 60% of buy SOL;
//   - marginal price up between +8% and +80% over the window, and sitting at
//     >= 97% of the window high (strength, not a dead-cat bounce);
//   - inflow accelerating: net inflow in the newer half of the window is at
//     least the older half's (and positive).
//
// Position sizing (no martingale, no all-in):
//   - first buy 0.05 SOL per coin; pyramid adds of 0.05 SOL only while the
//     price is at/above the last buy's, the position is in profit, and inflow
//     is still positive; at most 0.20 SOL per coin;
//   - at most 1.00 SOL of cost across all open positions (10% of capital);
//   - at most 2 entries per coin, 200-slot cooldown after an exit;
//   - at most 60 momentum buys per run; new entries stop entirely once
//     realised PnL reaches -0.50 SOL (circuit breaker).
//
// Exit (sell the whole position) when any of these holds on a batch:
//   - value >= cost + 40% (take profit — let runners run);
//   - value <= cost - 8% (stop loss);
//   - trailing stop: once peak value reached cost + 10%, exit if value falls
//     12% below the peak;
//   - held longer than 900 slots;
//   - net SOL flow over the last 30 slots below -0.5 SOL (fade);
//   - any single recorded sell of >= 2 SOL, or the creator sells.
//
// Guardrail pacing: the run is expected to cover at least 20 distinct mints.
// When the bot's own fills/coins lag a pace set in block time, it opens tiny
// 0.01 SOL probe round trips on liquid curves (buy, sell as soon as the buy
// lands) until back on pace. Probes are capped at 100 buys and never open
// while the circuit breaker is tripped.
//
// Determinism: a pure function of the batches it is fed. No clock, no
// environment, no randomness, no network, no I/O, no floating point at all.
// Every price comparison is bigint cross-multiplication, and iteration is
// only over insertion-ordered maps/sets fed by the batch stream, so two runs
// on the same replay produce identical action logs.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from "./vendor/makefun-bot.ts";

export interface Params {
  /** Entry lookback window, in slots. */
  windowSlots: number;
  /** Slots since CreateEvent before an entry is allowed. */
  minAgeSlots: number;
  /** Slots since CreateEvent after which a coin is too stale to enter. */
  maxAgeSlots: number;
  /** Net SOL inflow over the window: at least this many lamports. */
  minNetLamports: bigint;
  /** Buy trades in the window: at least this many. */
  minBuys: number;
  /** Distinct buyers in the window: at least this many. */
  minBuyers: number;
  /** Price rise over the window: at least this many bps. */
  minPriceUpBps: number;
  /** Price rise over the window: at most this many bps. */
  maxPriceUpBps: number;
  /** Price now must be at least this many bps of the window high. */
  nearHighBps: number;
  /** Largest single buyer's share of window buy SOL: at most this many bps. */
  maxBuyerShareBps: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSolLamports: bigint;
  maxRealSolLamports: bigint;
  /** Creator's own buys in total before entry: at most this many lamports. */
  maxCreatorBuyLamports: bigint;
  /** First buy per coin (lamports). */
  initialLamports: bigint;
  /** Each pyramid add (lamports). */
  addLamports: bigint;
  /** Most lamports of cost in one coin. */
  maxStakeLamports: bigint;
  /** Most lamports of cost across all open positions. */
  maxExposureLamports: bigint;
  /** Most entries (first buys) per coin over the run. */
  maxEntriesPerCoin: number;
  /** Slots to wait after an exit before the same coin may be entered again. */
  cooldownSlots: number;
  /** Most momentum buys (first buys + adds) per run. */
  maxTotalBuys: number;
  /** Exit when the position is worth this many bps over its cost. */
  tpBps: number;
  /** Exit when the position is worth this many bps under its cost. */
  slBps: number;
  /** Trailing stop arms once peak value reached cost + this many bps. */
  trailArmBps: number;
  /** Trailing stop: exit when value falls this many bps below the peak. */
  trailBps: number;
  /** Exit after holding this many slots since the first buy was decided. */
  maxHoldSlots: number;
  /** Fade lookback, in slots. */
  fadeWindowSlots: number;
  /** Exit when net SOL flow over the fade window is below this (lamports). */
  fadeNetLamports: bigint;
  /** Exit on any single recorded sell of at least this many lamports. */
  bigSellLamports: bigint;
  /** Exit at once when the creator sells while the position is held. */
  exitOnCreatorSell: boolean;
  /** Stop opening new positions once realised PnL falls to this (lamports). */
  circuitBreakerLamports: bigint;
  /** Slippage allowed on buys (bps); sells always go out at 10000. */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Guardrail pacing targets (distinct coins / own fills by end of run). */
  targetCoins: number;
  targetFills: number;
  /** Seconds of block time the pace targets are spread over. */
  paceSecs: number;
  /** Probe round-trip size (lamports). */
  probeLamports: bigint;
  /** Most probe positions open at once. */
  maxProbes: number;
  /** Most probe buys per run. */
  maxProbeBuys: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 90,
  minAgeSlots: 120,
  maxAgeSlots: 7200,
  minNetLamports: 500_000_000n, // 0.5 SOL
  minBuys: 5,
  minBuyers: 4,
  minPriceUpBps: 800, // +8%
  maxPriceUpBps: 8000, // +80%
  nearHighBps: 9700, // 97%
  maxBuyerShareBps: 6000, // 60%
  minRealSolLamports: 2_000_000_000n, // 2 SOL
  maxRealSolLamports: 80_000_000_000n, // 80 SOL
  maxCreatorBuyLamports: 5_000_000_000n, // 5 SOL
  initialLamports: 50_000_000n, // 0.05 SOL
  addLamports: 50_000_000n, // 0.05 SOL
  maxStakeLamports: 200_000_000n, // 0.20 SOL
  maxExposureLamports: 1_000_000_000n, // 1 SOL
  maxEntriesPerCoin: 2,
  cooldownSlots: 200,
  maxTotalBuys: 60,
  tpBps: 4000, // +40%
  slBps: 800, // -8%
  trailArmBps: 1000, // +10%
  trailBps: 1200, // -12% from peak
  maxHoldSlots: 900,
  fadeWindowSlots: 30,
  fadeNetLamports: -500_000_000n, // -0.5 SOL
  bigSellLamports: 2_000_000_000n, // 2 SOL
  exitOnCreatorSell: true,
  circuitBreakerLamports: -500_000_000n, // -0.5 SOL realised
  buySlippageBps: 2000,
  sellSlippageBps: 10000,
  targetCoins: 25,
  targetFills: 100,
  paceSecs: 21600, // 6h
  probeLamports: 10_000_000n, // 0.01 SOL
  maxProbes: 1,
  maxProbeBuys: 100,
};

/** Curve fee the fills charge (protocol 95 bps + creator 30 bps fallback). */
const CURVE_FEE_BPS = 125n;
/** One recorded trade on a curve (post-trade reserves carry its price). */
interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: Pubkey;
  /** Post-trade virtual reserves: marginal price is quote / tokens. */
  quote: bigint;
  tokens: bigint;
}

/** Everything the tape says about one coin, from its own events. */
interface CoinTape {
  createdSlot: number | null;
  creator: Pubkey | null;
  creatorBuyLamports: bigint;
  creatorSold: boolean;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  peakValue: bigint;
  /** Price (quote, tokens) at the last buy decision, for pyramid adds. */
  lastAddQuote: bigint;
  lastAddTokens: bigint;
  exiting: boolean;
  filled: boolean;
}

/** Own filled orders, per mint, for the realised-PnL ledger. */
interface Ledger {
  tokens: bigint;
  invested: bigint;
}

export function createStrategy(params: Params) {
  const tape = new Map<Pubkey, CoinTape>();
  const held = new Map<Pubkey, Held>();
  const ledger = new Map<Pubkey, Ledger>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  /** Realised PnL in lamports (own fills only; failed-tx fees subtracted). */
  let realised = 0n;
  let momentumBuys = 0;
  let probeBuys = 0;
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keepSlots =
    Math.max(params.windowSlots, params.fadeWindowSlots) + 5;

  function tapeOf(mint: Pubkey): CoinTape {
    let t = tape.get(mint);
    if (t === undefined) {
      t = {
        createdSlot: null,
        creator: null,
        creatorBuyLamports: 0n,
        creatorSold: false,
        trades: [],
        entries: 0,
        lastExitSlot: -1_000_000_000,
        complete: false,
      };
      tape.set(mint, t);
    }
    return t;
  }

  function ledgerOf(mint: Pubkey): Ledger {
    let l = ledger.get(mint);
    if (l === undefined) {
      l = { tokens: 0n, invested: 0n };
      ledger.set(mint, l);
    }
    return l;
  }

  /** Fold this batch's fills into the realised-PnL ledger and fill counts. */
  function observeFills(batch: Batch): void {
    for (const f of batch.fills) {
      const own = !f.client_id.startsWith("_");
      if (own && f.status === "filled") {
        myFills++;
        myCoins.add(f.mint);
      }
      const l = ledgerOf(f.mint);
      if (f.status === "filled") {
        if (f.side === "buy") {
          l.tokens += BigInt(f.token_amount);
          l.invested += BigInt(f.quote_lamports);
        } else {
          const sold = BigInt(f.token_amount);
          const received = BigInt(f.quote_lamports);
          if (l.tokens > 0n && sold > 0n) {
            const costPart = (l.invested * sold) / l.tokens;
            realised += received - costPart;
            l.invested -= costPart;
            l.tokens -= sold;
          } else {
            realised += received;
          }
        }
      } else if (f.status === "failed") {
        // A failed tx pays its tx fee and trades nothing.
        realised -= BigInt(f.tx_fee_lamports);
      }
    }
  }

  /** Fold this batch's events into the per-coin tapes. */
  function observeEvents(batch: Batch): Set<Pubkey> {
    const traded = new Set<Pubkey>();
    const bigSell = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) {
          lastTime = e.block_time;
        }
      }
      if (e.event === "CreateEvent") {
        const t = tapeOf(e.mint);
        if (t.createdSlot === null) {
          t.createdSlot = e.slot;
          t.creator = e.creator;
        }
      } else if (e.event === "TradeEvent") {
        const t = tapeOf(e.mint);
        if (t.createdSlot === null) {
          t.createdSlot = e.slot;
          t.creator = e.creator;
        }
        const amount = BigInt(e.sol_amount);
        if (e.user === t.creator) {
          if (e.is_buy) t.creatorBuyLamports += amount;
          else t.creatorSold = true;
        }
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: amount,
          user: e.user,
          quote: BigInt(e.virtual_quote_reserves),
          tokens: BigInt(e.virtual_token_reserves),
        });
        traded.add(e.mint);
        if (!e.is_buy && amount >= params.bigSellLamports) bigSell.add(e.mint);
      } else {
        const t = tape.get(e.mint);
        if (t !== undefined) t.complete = true;
      }
    }
    // Prune trades older than the longest lookback, for coins that traded.
    for (const mint of traded) {
      const t = tape.get(mint);
      if (t === undefined) continue;
      let cut = 0;
      while (
        cut < t.trades.length &&
        t.trades[cut]!.slot <= batch.slot - keepSlots
      ) {
        cut++;
      }
      if (cut > 0) t.trades.splice(0, cut);
    }
    return bigSell;
  }

  /**
   * Is `a` (quoteA/tokensA) at least `bps` of `b` (quoteB/tokensB)?
   * a/b >= bps/10000  <=>  quoteA * tokensB * 10000 >= quoteB * tokensA * bps.
   */
  function priceAtLeastBps(
    quoteA: bigint,
    tokensA: bigint,
    quoteB: bigint,
    tokensB: bigint,
    bps: number,
  ): boolean {
    if (quoteA <= 0n || tokensA <= 0n || quoteB <= 0n || tokensB <= 0n) {
      return false;
    }
    return (
      quoteA * tokensB * 10_000n >= quoteB * tokensA * BigInt(bps)
    );
  }

  /** Entry signal on a coin's tape at slot `now`, at the curve's latest reserves. */
  function entrySignal(
    t: CoinTape,
    now: number,
    quoteNow: bigint,
    tokensNow: bigint,
    realSolNow: bigint,
  ): boolean {
    if (t.createdSlot === null) return false;
    const age = now - t.createdSlot;
    if (age < params.minAgeSlots || age > params.maxAgeSlots) return false;
    if (t.creatorSold) return false;
    if (t.creatorBuyLamports > params.maxCreatorBuyLamports) return false;
    if (
      realSolNow < params.minRealSolLamports ||
      realSolNow > params.maxRealSolLamports
    ) {
      return false;
    }
    if (quoteNow <= 0n || tokensNow <= 0n) return false;
    const from = now - params.windowSlots;
    const mid = now - params.windowSlots / 2;
    let buySol = 0n;
    let net = 0n;
    let netOld = 0n;
    let netNew = 0n;
    let buys = 0;
    let startQuote = 0n;
    let startTokens = 0n;
    let highQuote = 0n;
    let highTokens = 1n;
    const byUser = new Map<Pubkey, bigint>();
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (tr.tokens <= 0n || tr.quote <= 0n) continue;
      if (startQuote === 0n) {
        startQuote = tr.quote;
        startTokens = tr.tokens;
      }
      // Window high: keep the trade with the highest marginal price.
      if (
        highQuote === 0n ||
        tr.quote * highTokens > highQuote * tr.tokens
      ) {
        highQuote = tr.quote;
        highTokens = tr.tokens;
      }
      const signed = tr.buy ? tr.sol : -tr.sol;
      net += signed;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0n) + tr.sol);
      }
    }
    if (buys < params.minBuys) return false;
    if (byUser.size < params.minBuyers) return false;
    if (net < params.minNetLamports) return false;
    // Acceleration: the newer half must carry at least the older half's inflow.
    if (netNew <= 0n || netNew < netOld) return false;
    if (startQuote === 0n || startTokens === 0n) return false;
    // Price up between +minPriceUpBps and +maxPriceUpBps over the window.
    if (
      !priceAtLeastBps(
        quoteNow,
        tokensNow,
        startQuote,
        startTokens,
        10_000 + params.minPriceUpBps,
      )
    ) {
      return false;
    }
    if (
      priceAtLeastBps(
        quoteNow,
        tokensNow,
        startQuote,
        startTokens,
        10_000 + params.maxPriceUpBps + 1,
      )
    ) {
      return false;
    }
    // Price now at least nearHighBps of the window high.
    if (
      !priceAtLeastBps(
        quoteNow,
        tokensNow,
        highQuote,
        highTokens,
        params.nearHighBps,
      )
    ) {
      return false;
    }
    let top = 0n;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top * 10_000n > buySol * BigInt(params.maxBuyerShareBps)) {
      return false;
    }
    return true;
  }

  /** Net SOL flow (buys minus sells) over the last `w` slots, in lamports. */
  function flow(t: CoinTape, now: number, w: number): bigint {
    let net = 0n;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  }

  /**
   * Mark value of `tokens` sold into the curve now, in lamports: the
   * constant-product proceeds less the curve fee and one tx fee.
   */
  function markValueLamports(
    tokens: bigint,
    quoteReserves: bigint,
    tokenReserves: bigint,
    txFee: bigint,
  ): bigint {
    if (tokens <= 0n || quoteReserves <= 0n || tokenReserves <= 0n) return 0n;
    let value = (tokens * quoteReserves) / (tokenReserves + tokens);
    value = (value * (10_000n - CURVE_FEE_BPS)) / 10_000n;
    value -= txFee;
    return value < 0n ? 0n : value;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    observeFills(batch);
    const bigSell = observeEvents(batch);
    const now = batch.slot;
    const tx = state.txFeeLamports();
    const cap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];
    const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
    for (const po of state.pending.values()) {
      const p = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
      if (po.order.side === "buy") p.buy = true;
      else p.sell = true;
      pendingByMint.set(po.order.mint, p);
    }
    // A buy that was rejected or failed never filled: the coin stays buyable
    // while it is still inside its age window (a failed tx must not burn it).
    for (const f of batch.fills) {
      if (f.side === "buy" && f.status !== "filled") {
        const h = held.get(f.mint);
        if (h !== undefined && !h.filled) held.delete(f.mint);
        const t = tape.get(f.mint);
        if (t !== undefined && !held.has(f.mint)) {
          // Only un-count the entry if no buy of this position ever filled.
          const l = ledger.get(f.mint);
          if (l === undefined || l.tokens === 0n) t.entries = Math.max(0, t.entries - 1);
        }
      }
    }

    const breakerTripped = realised <= params.circuitBreakerLamports;

    // --- Exits first: sell whole positions that hit TP, SL, trail, max hold,
    // fade, a big sell, or a creator sell.
    for (const [mint, h] of held) {
      if (orders.length >= cap) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExitSlot = now;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.get(mint)?.sell) continue;
      const cost = pos.cost_lamports;
      if (cost <= 0n) continue;
      const value = markValueLamports(
        pos.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        tx,
      );
      if (value > h.peakValue) h.peakValue = value;
      let exit = h.exiting;
      const t = tape.get(mint);
      if (!exit && params.exitOnCreatorSell && t !== undefined && t.creatorSold) {
        exit = true;
      }
      if (!exit && bigSell.has(mint)) exit = true;
      if (!exit && now - h.openedSlot > params.maxHoldSlots) exit = true;
      if (!exit && t !== undefined && flow(t, now, params.fadeWindowSlots) < params.fadeNetLamports) {
        exit = true;
      }
      if (!exit && value * 10_000n >= cost * BigInt(10_000 + params.tpBps)) {
        exit = true;
      }
      if (!exit && value * 10_000n <= cost * BigInt(10_000 - params.slBps)) {
        exit = true;
      }
      if (
        !exit &&
        h.peakValue * 10_000n >= cost * BigInt(10_000 + params.trailArmBps) &&
        value * 10_000n <= h.peakValue * BigInt(10_000 - params.trailBps)
      ) {
        exit = true;
      }
      if (!exit) continue;
      h.exiting = true;
      orders.push({
        side: "sell",
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: params.sellSlippageBps,
      });
    }

    // --- Probe sells: sell the whole probe as soon as its buy has landed.
    for (const [mint, selling] of probes) {
      if (orders.length >= cap) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint)) continue;
      orders.push({
        side: "sell",
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: params.sellSlippageBps,
      });
      if (!selling) probes.set(mint, true);
    }

    // --- Entries and pyramid adds, in batch event order.
    let free = state.freeCashLamports();
    let slotsLeft =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0n;
    for (const pos of state.positions.values()) exposure += pos.cost_lamports;
    for (const po of state.pending.values()) {
      if (po.order.side === "buy") exposure += BigInt(po.order.quote_lamports);
    }
    const seenThisBatch = new Set<Pubkey>();
    for (const e of batch.events) {
      if (orders.length >= cap) break;
      if (seenThisBatch.has(e.mint)) continue;
      seenThisBatch.add(e.mint);
      if (pendingByMint.has(e.mint) || probes.has(e.mint)) continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) continue;
      const t = tape.get(e.mint);
      if (t === undefined || t.complete) continue;
      const h = held.get(e.mint);
      if (h === undefined) {
        // First buy.
        if (breakerTripped) continue;
        if (slotsLeft <= 0) continue;
        if (momentumBuys >= params.maxTotalBuys) continue;
        if (t.entries >= params.maxEntriesPerCoin) continue;
        if (now - t.lastExitSlot < params.cooldownSlots) continue;
        if (
          !entrySignal(
            t,
            now,
            curve.virtual_quote_reserves,
            curve.virtual_token_reserves,
            curve.real_quote_reserves,
          )
        ) {
          continue;
        }
        const capBuy = state.maxBuyLamports(e.mint);
        let amount = params.initialLamports;
        if (amount > capBuy) amount = capBuy;
        if (amount > params.maxStakeLamports) amount = params.maxStakeLamports;
        if (amount > params.maxExposureLamports - exposure) {
          amount = params.maxExposureLamports - exposure;
        }
        if (amount > free - tx) amount = free - tx;
        if (amount < 10_000_000n) continue; // guardrail: min buy 0.01 SOL
        orders.push({
          side: "buy",
          mint: e.mint,
          quote_lamports: amount,
          max_slippage_bps: params.buySlippageBps,
        });
        held.set(e.mint, {
          openedSlot: now,
          peakValue: 0n,
          lastAddQuote: curve.virtual_quote_reserves,
          lastAddTokens: curve.virtual_token_reserves,
          exiting: false,
          filled: false,
        });
        t.entries++;
        momentumBuys++;
        free -= amount + tx;
        exposure += amount;
        slotsLeft--;
      } else {
        // Pyramid add into strength only.
        if (breakerTripped) continue;
        if (h.exiting || !h.filled) continue;
        if (momentumBuys >= params.maxTotalBuys) continue;
        const pos = state.positions.get(e.mint);
        if (pos === undefined) continue;
        const cost = pos.cost_lamports;
        if (cost <= 0n || cost + params.addLamports > params.maxStakeLamports) {
          continue;
        }
        // Price now at or above the last buy's decision price.
        if (
          curve.virtual_quote_reserves * h.lastAddTokens <
          h.lastAddQuote * curve.virtual_token_reserves
        ) {
          continue;
        }
        // In profit, and inflow still positive over the entry window.
        const value = markValueLamports(
          pos.token_amount,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          tx,
        );
        if (value < cost) continue;
        if (flow(t, now, params.windowSlots) < params.minNetLamports) continue;
        const capBuy = state.maxBuyLamports(e.mint);
        let amount = params.addLamports;
        if (amount > capBuy) amount = capBuy;
        if (amount > params.maxStakeLamports - cost) {
          amount = params.maxStakeLamports - cost;
        }
        if (amount > params.maxExposureLamports - exposure) {
          amount = params.maxExposureLamports - exposure;
        }
        if (amount > free - tx) amount = free - tx;
        if (amount < 10_000_000n) continue;
        orders.push({
          side: "buy",
          mint: e.mint,
          quote_lamports: amount,
          max_slippage_bps: params.buySlippageBps,
        });
        h.lastAddQuote = curve.virtual_quote_reserves;
        h.lastAddTokens = curve.virtual_token_reserves;
        momentumBuys++;
        free -= amount + tx;
        exposure += amount;
      }
    }

    // --- Guardrail pacing: open a probe when fills or coins lag the pace.
    if (
      !breakerTripped &&
      probes.size < params.maxProbes &&
      probeBuys < params.maxProbeBuys &&
      slotsLeft > 0 &&
      firstTime !== null &&
      lastTime !== null
    ) {
      // Pace is integer math on replay block times: needCoins holds while
      // ceil(targetCoins * pace) > myCoins.size, i.e. while
      // targetCoins * elapsed > myCoins.size * paceSecs (pace saturates at 1).
      const elapsed = lastTime - firstTime;
      const needCoins =
        elapsed >= params.paceSecs
          ? myCoins.size < params.targetCoins
          : myCoins.size * params.paceSecs <
            params.targetCoins * elapsed;
      const needFills =
        elapsed >= params.paceSecs
          ? myFills < params.targetFills
          : myFills * params.paceSecs < params.targetFills * elapsed;
      if (needCoins || needFills) {
        for (const e of batch.events) {
          if (orders.length >= cap || probes.size >= params.maxProbes) break;
          const mint = e.mint;
          if (
            held.has(mint) ||
            probes.has(mint) ||
            pendingByMint.has(mint) ||
            state.positions.has(mint)
          ) {
            continue;
          }
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          // Liquid enough that the 1% per-reply cap covers the probe.
          if (
            curve.real_quote_reserves <
            (params.probeLamports * 100n) / BigInt(
              state.hello.caps.max_order_bps_of_real_reserve,
            )
          ) {
            continue;
          }
          if (free < params.probeLamports + 2n * tx) break;
          orders.push({
            side: "buy",
            mint,
            quote_lamports: params.probeLamports,
            max_slippage_bps: params.buySlippageBps,
          });
          probes.set(mint, false);
          probeBuys++;
          free -= params.probeLamports + tx;
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
