// Paper-trading strategy for the pump.fun replay sprint.
//
// Idea: only trade coins created inside the window, and only once a coin has
// proven itself: at least 10 SOL of real reserves, at least 50 trades from at
// least 50 distinct buyers, price already up 20%+ from its first trade but not
// yet faded from its peak, and a recent 40-slot window whose buy quote volume
// is at least twice the sell side with the price still rising. Chasing young
// coins and loose momentum both lost money in testing; the filters above are
// what survived. Exits are mechanical and quick to cut losses: take profit at
// +35%, a hard stop at -6% (the single most valuable setting in testing), a
// trailing stop once a position is up 20%, and a time stop after 1200 slots
// without progress. Late in the window, if round trips lag the breadth
// guardrail, a near-primary quality tier tops up the count at half stake.
//
// Everything is deterministic: no clock, no randomness, iteration follows
// insertion order of the maps built from the event stream itself.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface StrategyParams {
  stakeLamports: bigint;
  fallbackStakeLamports: bigint;
  minBuyLamports: bigint;
  maxAgeSlots: number;
  minRealReserveLamports: bigint;
  minTrades: number;
  buySellRatio: number;
  minGain: number;
  relaxedMinGain: number;
  relaxedBuySellRatio: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  takeProfit: number;
  hardStop: number;
  trailArm: number;
  trailDrop: number;
  timeStopSlots: number;
  timeStopMaxGain: number;
  relaxAfterSlots: number;
  relaxBelowTrips: number;
  windowSlots: number;
  recentMinTrades: number;
  recentBuySellRatio: number;
  recentMinGain: number;
  maxPeakDrop: number;
  maxGain: number;
  maxEntryGainPct: number;
  entryMode: string;
  minBuyers: number;
}

export const DEFAULT_PARAMS: StrategyParams = {
  stakeLamports: 100_000_000n,
  fallbackStakeLamports: 50_000_000n,
  minBuyLamports: 10_000_000n,
  maxAgeSlots: 3000,
  minRealReserveLamports: 10_000_000_000n,
  minTrades: 50,
  buySellRatio: 2.0,
  minGain: 0.2,
  relaxedMinGain: 0.1,
  relaxedBuySellRatio: 1.8,
  buySlippageBps: 2500,
  sellSlippageBps: 10_000,
  takeProfit: 0.35,
  hardStop: -0.06,
  trailArm: 0.20,
  trailDrop: 0.12,
  timeStopSlots: 1200,
  timeStopMaxGain: 0.05,
  relaxAfterSlots: 40_000,
  relaxBelowTrips: 14,
  windowSlots: 40,
  recentMinTrades: 5,
  recentBuySellRatio: 2.0,
  recentMinGain: 0.02,
  maxPeakDrop: 0.1,
  maxGain: 0.8,
  maxEntryGainPct: 5.0,
  entryMode: 'recent',
  minBuyers: 50,
};

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  quote: bigint;
  price: number;
}

interface MintStats {
  createdSlot: number;
  firstVq: bigint;
  firstVt: bigint;
  trades: number;
  buyQuote: bigint;
  sellQuote: bigint;
  peakPrice: number;
  recent: RecentTrade[];
  buyers: Set<string>;
  sellers: Set<string>;
}

interface PosInfo {
  entrySlot: number;
  peakRatio: number;
}

const priceOf = (vq: bigint, vt: bigint): number => Number(vq) / Number(vt);

export function createStrategy(params: StrategyParams = DEFAULT_PARAMS) {
  const stats = new Map<string, MintStats>();
  const attempted = new Set<string>();
  const bought = new Set<string>();
  const roundTripped = new Set<string>();
  const posInfo = new Map<string, PosInfo>();
  let firstSlot = -1;

  function ingest(batch: Batch): void {
    if (firstSlot < 0) firstSlot = batch.slot;
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= params.minBuyLamports) bought.add(f.mint);
      if (f.side === 'sell' && bought.has(f.mint)) roundTripped.add(f.mint);
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!stats.has(e.mint)) {
          stats.set(e.mint, {
            createdSlot: e.slot,
            firstVq: 0n,
            firstVt: 0n,
            trades: 0,
            buyQuote: 0n,
            sellQuote: 0n,
            peakPrice: 0,
            recent: [],
            buyers: new Set<string>(),
            sellers: new Set<string>(),
          });
        }
      } else if (e.event === 'TradeEvent') {
        const s = stats.get(e.mint);
        if (s === undefined) continue;
        if (s.trades === 0) {
          s.firstVq = BigInt(e.virtual_quote_reserves);
          s.firstVt = BigInt(e.virtual_token_reserves);
        }
        s.trades += 1;
        if (e.is_buy) {
          s.buyQuote += BigInt(e.sol_amount);
          s.buyers.add(e.user);
        } else {
          s.sellQuote += BigInt(e.sol_amount);
          s.sellers.add(e.user);
        }
        const px = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (px > s.peakPrice) s.peakPrice = px;
        s.recent.push({ slot: e.slot, isBuy: e.is_buy, quote: BigInt(e.sol_amount), price: px });
        const floor = e.slot - params.windowSlots;
        while (s.recent.length > 0 && s.recent[0]!.slot < floor) s.recent.shift();
      }
    }
  }

  function sellAll(state: BotState, mint: string, orders: OrderInput[]): void {
    const pos = state.positions.get(mint);
    if (pos === undefined) return;
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell' && p.order.mint === mint) return;
    }
    orders.push({
      side: 'sell',
      mint,
      token_amount: pos.token_amount,
      max_slippage_bps: params.sellSlippageBps,
    });
  }

  function exits(state: BotState, orders: OrderInput[]): void {
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        posInfo.delete(mint);
        continue;
      }
      let info = posInfo.get(mint);
      if (info === undefined) {
        info = { entrySlot: state.slot, peakRatio: 1 };
        posInfo.set(mint, info);
      }
      // Mark-to-market value of the whole position on the current curve.
      const vq = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      const value = (pos.token_amount * vq) / (vt + pos.token_amount);
      const ratio = Number(value) / Number(pos.cost_lamports);
      if (ratio > info.peakRatio) info.peakRatio = ratio;
      const heldSlots = state.slot - info.entrySlot;
      const exit =
        ratio >= 1 + params.takeProfit ||
        ratio <= 1 + params.hardStop ||
        (info.peakRatio >= 1 + params.trailArm && ratio <= info.peakRatio * (1 - params.trailDrop)) ||
        (heldSlots > params.timeStopSlots && ratio < 1 + params.timeStopMaxGain);
      if (exit) sellAll(state, mint, orders);
    }
    for (const mint of [...posInfo.keys()]) {
      if (!state.positions.has(mint)) posInfo.delete(mint);
    }
  }

  function entries(state: BotState, orders: OrderInput[]): void {
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    const elapsed = firstSlot < 0 ? 0 : state.slot - firstSlot;
    const relaxed = elapsed > params.relaxAfterSlots && roundTripped.size < params.relaxBelowTrips;
    const minGain = relaxed ? params.relaxedMinGain : params.minGain;
    const minRatio = relaxed ? params.relaxedBuySellRatio : params.buySellRatio;
    const stake = relaxed ? params.fallbackStakeLamports : params.stakeLamports;
    // freeCashLamports already nets pending buys and their tx fees.
    let free = state.freeCashLamports();
    let committed = state.committedPositionCount();
    for (const [mint, s] of stats) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (attempted.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (state.slot - s.createdSlot > params.maxAgeSlots && !relaxed) continue;
      if (relaxed && state.slot - s.createdSlot > params.maxAgeSlots * 4) continue;
      const reserveFloor = relaxed ? 8_000_000_000n : params.minRealReserveLamports;
      if (curve.real_quote_reserves < reserveFloor) continue;
      if (s.trades < (relaxed ? 40 : params.minTrades) || s.firstVt === 0n) continue;
      if (s.buyers.size < (relaxed ? 45 : params.minBuyers)) continue;
      const nowPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const gain = nowPrice / priceOf(s.firstVq, s.firstVt) - 1;
      if (params.entryMode === 'early' && !relaxed) {
        // Early mode: take the coin while it is still cheap, as soon as the
        // tape is not one-sided selling; exits do the risk work.
        const sellQ = s.sellQuote === 0n ? 1n : s.sellQuote;
        if (Number(s.buyQuote) / Number(sellQ) < params.buySellRatio) continue;
        if (gain < -0.05) continue;
      } else if (gain < minGain || gain > params.maxGain) continue;
      // Chase cap: never open a coin already up >500% from its first trade, to avoid buying the exhausted tail of a pump.
      if (gain > params.maxEntryGainPct) continue;
      if (params.entryMode !== 'early' && s.peakPrice > 0 && nowPrice < s.peakPrice * (1 - params.maxPeakDrop)) continue;
      if (relaxed) {
        // Breadth top-ups still need a live tape: recent buy dominance and a
        // non-falling recent price, just at looser thresholds than primary.
        let rBuy = 0n;
        let rSell = 0n;
        for (const t of s.recent) {
          if (t.isBuy) rBuy += t.quote;
          else rSell += t.quote;
        }
        if (s.recent.length < 3) continue;
        const rSellQ = rSell === 0n ? 1n : rSell;
        if (Number(rBuy) / Number(rSellQ) < minRatio) continue;
        const firstRecent = s.recent[0]!;
        if (firstRecent.price > 0 && nowPrice / firstRecent.price - 1 < 0) continue;
      } else if (params.entryMode === 'early') {
        // Early mode already applied its cumulative tape check above.
      } else {
        // Recent-window tape: fresh buy dominance and a rising price inside
        // the last windowSlots, not just a strong open that already faded.
        let rBuy = 0n;
        let rSell = 0n;
        for (const t of s.recent) {
          if (t.isBuy) rBuy += t.quote;
          else rSell += t.quote;
        }
        if (s.recent.length < params.recentMinTrades) continue;
        const rSellQ = rSell === 0n ? 1n : rSell;
        if (Number(rBuy) / Number(rSellQ) < params.recentBuySellRatio) continue;
        const firstRecent = s.recent[0]!;
        if (firstRecent.price > 0 && nowPrice / firstRecent.price - 1 < params.recentMinGain) continue;
      }
      if (committed >= caps.max_open_positions) break;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < stake ? cap : stake;
      if (amount < params.minBuyLamports) continue;
      if (free < amount + tx * 2n) continue;
      attempted.add(mint);
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: params.buySlippageBps });
      free -= amount + tx;
      committed += 1;
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      ingest(batch);
      const orders: OrderInput[] = [];
      exits(state, orders);
      entries(state, orders);
      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
