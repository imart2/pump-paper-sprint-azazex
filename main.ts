// Pump.fun Paper Sprint bot (pumpfun-replay/v2).
//
// What the dev window taught, and what this bot does about it:
//  - Most bonding curves die. Chasing generic momentum after the move has
//    printed loses to the ~1.25%-per-side curve fees: a round trip needs
//    roughly +2.6% just to break even.
//  - The least-bad entries are broad launches: many distinct buyers in the
//    first slots, no single whale dominating, real reserve already several
//    SOL, creator not selling. Those get a conviction stake (Tier A).
//  - The guardrail needs round trips >= 0.01 SOL on >= 20 distinct mints,
//    so a second tier (Tier B) takes small stakes on decent launches to
//    clear the guardrail with margin in a six-hour final, without letting
//    filler trades dominate PnL.
//  - Exits are quick and mechanical: take profit, stop loss, a trailing
//    stop once in profit, a time stop, and a dead-curve exit. Winners on
//    pump.fun round-trip fast; holding for hours mostly gives gains back.
//
// Deterministic: no clock, no environment, no Math.random. One entry per
// mint, at most five positions (harness cap), stakes capped by the harness
// 1%-of-real-reserve order cap.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

const P = {
  windowSlots: 600, // flow lookback for launch breadth
  maxAgeSlots: 1500, // only young curves: the launch is the signal
  // Tier A: broad launch, conviction stake.
  tierA: {
    minRealSol: 6,
    maxRealSol: 45,
    minUniqueBuyers: 12,
    maxSingleBuySol: 2.5,
    stakeSol: 0.25,
    takeProfit: 0.25,
    stopLoss: -0.05,
    trailArm: 0.12,
    trailDrop: 0.06,
    timeStopSlots: 1800,
  },
  // Tier B: decent launch, small stake, mainly guardrail + optionality.
  tierB: {
    minRealSol: 4,
    maxRealSol: 35,
    minUniqueBuyers: 8,
    maxSingleBuySol: 2.5,
    stakeSol: 0.02,
    takeProfit: 0.15,
    stopLoss: -0.05,
    trailArm: 0.08,
    trailDrop: 0.05,
    timeStopSlots: 900,
  },
  minStakeSol: 0.02,
  maxEntries: 80,
  maxBuysPerBatch: 3,
  deadSlots: 900,
  buySlippageBps: 700,
  sellSlippageBps: 900,
};

type Tier = 'A' | 'B';

interface FlowEvent {
  slot: number;
  buy: boolean;
  amt: number;
  user: string;
}

interface MintState {
  firstSlot: number;
  lastSlot: number;
  creator: string;
  flow: FlowEvent[];
  lastPrice: number;
  entered: boolean;
}

interface PositionMeta {
  tier: Tier;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
}

const mints = new Map<string, MintState>();
const held = new Map<string, PositionMeta>();
const pendingTier = new Map<string, Tier>();
const pendingSell = new Set<string>();
let entries = 0;
let firstBatchSlot = -1;
let batchCount = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

interface LaunchStats {
  buys: number;
  sells: number;
  buyVol: number;
  sellVol: number;
  uniqueBuyers: number;
  maxBuy: number;
  maxSell: number;
  creatorSold: boolean;
}

function launchStats(ms: MintState): LaunchStats {
  let buys = 0;
  let sells = 0;
  let buyVol = 0;
  let sellVol = 0;
  let maxBuy = 0;
  let maxSell = 0;
  let creatorSold = false;
  const buyers = new Set<string>();
  for (const e of ms.flow) {
    if (e.buy) {
      buys += 1;
      buyVol += e.amt;
      buyers.add(e.user);
      if (e.amt > maxBuy) maxBuy = e.amt;
    } else {
      sells += 1;
      sellVol += e.amt;
      if (e.amt > maxSell) maxSell = e.amt;
      if (e.user === ms.creator) creatorSold = true;
    }
  }
  return { buys, sells, buyVol, sellVol, uniqueBuyers: buyers.size, maxBuy, maxSell, creatorSold };
}

// Classify a young mint into a tier, or null when it does not qualify.
function classify(ms: MintState, realSol: number, slot: number): Tier | null {
  if (slot - ms.firstSlot > P.maxAgeSlots) return null;
  const s = launchStats(ms);
  if (s.creatorSold) return null;
  if (s.sellVol > 0.35 * s.buyVol) return null; // sellers already active
  if (s.maxSell > 1) return null;
  const a = P.tierA;
  if (
    realSol >= a.minRealSol &&
    realSol <= a.maxRealSol &&
    s.uniqueBuyers >= a.minUniqueBuyers &&
    s.maxBuy <= a.maxSingleBuySol
  ) {
    return 'A';
  }
  const b = P.tierB;
  // Guardrail pacing: aim for at least one entry per 4000 slots elapsed
  // (a six-hour final is roughly 100k slots, so this targets ~25 distinct
  // mints). When behind pace, Tier B thresholds relax; the stake stays
  // tiny, so filler trades cannot dominate PnL.
  const behindPace = firstBatchSlot >= 0 && entries < (slot - firstBatchSlot) / 4000;
  const bMinReal = behindPace ? b.minRealSol - 1.5 : b.minRealSol;
  const bMinUb = behindPace ? b.minUniqueBuyers - 3 : b.minUniqueBuyers;
  const bMaxBuy = behindPace ? b.maxSingleBuySol + 1 : b.maxSingleBuySol;
  if (
    realSol >= bMinReal &&
    realSol <= b.maxRealSol &&
    s.uniqueBuyers >= bMinUb &&
    s.maxBuy <= bMaxBuy
  ) {
    return 'B';
  }
  return null;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstBatchSlot < 0) firstBatchSlot = slot;
    batchCount += 1;
    const orders: OrderInput[] = [];
    const tradedThisBatch: string[] = [];

    for (const f of batch.fills) {
      if (f.side === 'sell') {
        pendingSell.delete(f.mint);
        if (f.status === 'filled') held.delete(f.mint);
      }
      if (f.side === 'buy' && f.status === 'filled' && !held.has(f.mint)) {
        const c = state.curves.get(f.mint);
        const p = c ? priceOf(c.virtual_quote_reserves, c.virtual_token_reserves) : 0;
        held.set(f.mint, {
          tier: pendingTier.get(f.mint) ?? 'B',
          entrySlot: slot,
          entryPrice: p,
          peakPrice: p,
        });
        pendingTier.delete(f.mint);
      }
      if (f.side === 'buy' && f.status !== 'filled') {
        const ms = mints.get(f.mint);
        if (ms) ms.entered = false;
        pendingTier.delete(f.mint);
        entries = Math.max(0, entries - 1);
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!mints.has(e.mint)) {
          mints.set(e.mint, {
            firstSlot: e.slot,
            lastSlot: e.slot,
            creator: e.creator,
            flow: [],
            lastPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            entered: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let ms = mints.get(e.mint);
        if (!ms) {
          ms = {
            firstSlot: e.slot,
            lastSlot: e.slot,
            creator: e.creator,
            flow: [],
            lastPrice: 0,
            entered: false,
          };
          mints.set(e.mint, ms);
        }
        ms.lastSlot = e.slot;
        ms.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        ms.flow.push({
          slot: e.slot,
          buy: e.is_buy,
          amt: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
        });
        const cutoff = slot - P.windowSlots;
        while (ms.flow.length > 0 && ms.flow[0].slot < cutoff) ms.flow.shift();
        tradedThisBatch.push(e.mint);
      }
    }

    // Exits first.
    for (const [mint, meta] of held) {
      const pos = state.positions.get(mint);
      if (!pos || pos.token_amount === 0n) continue;
      if (pendingSell.has(mint)) continue;
      const c = state.curves.get(mint);
      if (!c || c.complete) continue;
      const price = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
      if (price <= 0) continue;
      if (meta.entryPrice <= 0) {
        meta.entryPrice = price;
        meta.peakPrice = price;
      }
      if (price > meta.peakPrice) meta.peakPrice = price;
      const cfg = meta.tier === 'A' ? P.tierA : P.tierB;
      const ret = price / meta.entryPrice - 1;
      const peakRet = meta.peakPrice / meta.entryPrice - 1;
      const heldSlots = slot - meta.entrySlot;
      const ms = mints.get(mint);
      const idleSlots = ms ? slot - ms.lastSlot : 0;

      let exit = false;
      if (ret >= cfg.takeProfit) exit = true;
      else if (ret <= cfg.stopLoss) exit = true;
      else if (peakRet >= cfg.trailArm && price <= meta.peakPrice * (1 - cfg.trailDrop)) exit = true;
      else if (heldSlots >= cfg.timeStopSlots) exit = true;
      else if (idleSlots >= P.deadSlots && heldSlots >= 200) exit = true;
      else if (heldSlots >= 200 && ret < 0 && ms) {
        const s = launchStats(ms);
        if (s.sellVol > s.buyVol && s.sells >= 3) exit = true;
      }
      if (exit && orders.length < 16) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: P.sellSlippageBps,
        });
        pendingSell.add(mint);
      }
    }

    // Entries: Tier A first, then Tier B, among mints traded this batch.
    const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (freeSlots > 0 && entries < P.maxEntries) {
      const seen = new Set<string>();
      const candidates: { mint: string; tier: Tier; stake: bigint; realSol: number }[] = [];
      for (const mint of tradedThisBatch) {
        if (seen.has(mint)) continue;
        seen.add(mint);
        const ms = mints.get(mint);
        const c = state.curves.get(mint);
        if (!ms || !c || c.complete || ms.entered) continue;
        if (held.has(mint) || state.positions.has(mint)) continue;
        const realSol = Number(c.real_quote_reserves) / SOL;
        const tier = classify(ms, realSol, slot);
        if (!tier) continue;
        const cfg = tier === 'A' ? P.tierA : P.tierB;
        const cap = state.maxBuyLamports(mint);
        const target = BigInt(Math.floor(cfg.stakeSol * SOL));
        const capStake = (cap * 92n) / 100n;
        const stake = target < capStake ? target : capStake;
        if (stake < BigInt(Math.floor(P.minStakeSol * SOL))) continue;
        candidates.push({ mint, tier, stake, realSol });
      }
      candidates.sort((x, y) =>
        x.tier === y.tier ? y.realSol - x.realSol : x.tier === 'A' ? -1 : 1,
      );
      let freeCash = state.freeCashLamports();
      let bought = 0;
      for (const cand of candidates) {
        if (bought >= Math.min(freeSlots, P.maxBuysPerBatch)) break;
        if (entries >= P.maxEntries) break;
        // Reserve position slots for Tier A: Tier B may use at most 3 of 5.
        if (cand.tier === 'B' && state.committedPositionCount() + bought >= 4) continue;
        if (cand.stake + 200_000n > freeCash) continue;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: cand.stake,
          max_slippage_bps: P.buySlippageBps,
        });
        const ms = mints.get(cand.mint);
        if (ms) ms.entered = true;
        pendingTier.set(cand.mint, cand.tier);
        entries += 1;
        bought += 1;
        freeCash -= cand.stake + 200_000n;
      }
    }

    if (batchCount % 2000 === 0) {
      for (const [mint, ms] of mints) {
        if (!held.has(mint) && slot - ms.lastSlot > 30_000) mints.delete(mint);
      }
    }

    return orders.slice(0, 16);
  },
});
