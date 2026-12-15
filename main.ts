// Selective momentum bot for pump.fun bonding curves (paper replay).
//
// Idea: most new curves die. Only buy a curve that already proved demand:
// real SOL reserve built up, many distinct buyers, recent buy volume clearly
// dominating sell volume, price rising but not yet parabolic, and no single
// wallet dominating the flow. Positions are small (the harness caps a buy at
// 1% of real reserve anyway), at most five at once, never re-buy a mint.
// Exits are mechanical: stop-loss, partial take-profit then a trailing stop,
// a momentum-reversal exit, and a time exit so capital keeps rotating enough
// to clear the 20-coin round-trip guardrail. If the buying pace is too slow
// to reach that guardrail, entry thresholds relax one notch (never sizing).
// Deterministic: no clock, no randomness, no network.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW = 250; // slots of recent flow examined for entry (~100 seconds)
const MAX_STAKE = 20_000_000n; // 0.02 SOL ceiling per coin
const MIN_STAKE = 15_000_000n; // 0.015 SOL floor (guardrail needs >= 0.01 round trip)

interface Flow { slot: number; sol: number; buy: boolean; user: string }
interface Coin {
  firstSlot: number;
  firstPrice: number;
  peakPrice: number;
  trades: number;
  buyers: Set<string>;
  flow: Flow[];
  marks: { slot: number; price: number }[];
}
interface Held {
  entrySlot: number;
  peakRatio: number;
  partialDone: boolean;
}

const coins = new Map<string, Coin>();
const heldInfo = new Map<string, Held>();
const everBought = new Set<string>();
let firstBatchSlot = -1;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    if (firstBatchSlot < 0) firstBatchSlot = batch.slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();
    const whaleBuy = new Map<string, number>(); // biggest single buy this batch, SOL

    // Record fills: remember when a position really started.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && !heldInfo.has(f.mint)) {
        heldInfo.set(f.mint, { entrySlot: f.slot, peakRatio: 1, partialDone: false });
      }
    }

    // Fold this batch's events into per-coin flow statistics.
    for (const e of batch.events) {
      if (e.event === 'CompleteEvent') continue;
      let c = coins.get(e.mint);
      const curve = state.curves.get(e.mint);
      const p = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
      if (!c) {
        c = { firstSlot: e.slot, firstPrice: p, peakPrice: p, trades: 0, buyers: new Set(), flow: [], marks: [] };
        coins.set(e.mint, c);
      }
      if (p > 0) {
        if (c.firstPrice === 0) c.firstPrice = p;
        if (p > c.peakPrice) c.peakPrice = p;
        const last = c.marks[c.marks.length - 1];
        if (!last || e.slot - last.slot >= 15) c.marks.push({ slot: e.slot, price: p });
        while (c.marks.length > 0 && e.slot - c.marks[0].slot > 900) c.marks.shift();
      }
      if (e.event === 'TradeEvent') {
        c.trades += 1;
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        if (e.is_buy) c.buyers.add(e.user);
        c.flow.push({ slot: e.slot, sol, buy: e.is_buy, user: e.user });
        if (e.is_buy && sol > (whaleBuy.get(e.mint) ?? 0)) whaleBuy.set(e.mint, sol);
        while (c.flow.length > 0 && e.slot - c.flow[0].slot > WINDOW) c.flow.shift();
        touched.add(e.mint);
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // ---- exits first: free slots before considering new entries ----
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint) || orders.length >= state.hello.caps.max_orders_per_batch) continue;
      const curve = state.curves.get(mint);
      const info = heldInfo.get(mint) ?? { entrySlot: batch.slot, peakRatio: 1, partialDone: false };
      heldInfo.set(mint, info);
      if (!curve || curve.complete || pos.cost_lamports === 0n) continue;
      // Estimated sell proceeds on the constant-product curve, net of ~1.25% fees.
      const vt = Number(curve.virtual_token_reserves);
      const vq = Number(curve.virtual_quote_reserves);
      const toks = Number(pos.token_amount);
      const proceeds = (vq * toks) / (vt + toks) * 0.9875;
      const ratio = proceeds / Number(pos.cost_lamports);
      if (ratio > info.peakRatio) info.peakRatio = ratio;
      const age = batch.slot - info.entrySlot;

      const c = coins.get(mint);
      let winBuy = 0, winSell = 0;
      if (c) for (const f of c.flow) { if (f.buy) winBuy += f.sol; else winSell += f.sol; }

      let sellFraction = 0;
      if (ratio <= 0.92) sellFraction = 1; // stop-loss
      else if (ratio >= 2.2) sellFraction = 1; // hard take-profit
      else if (!info.partialDone && ratio >= 1.15) { sellFraction = 0.5; info.partialDone = true; }
      else if (info.partialDone && ratio <= info.peakRatio * 0.78) sellFraction = 1; // trailing stop
      else if (winSell > winBuy * 1.6 + 0.3 && ratio < 0.97 && age > 60) sellFraction = 1; // flow flipped
      else if (age > 300 && ratio < 1.03) sellFraction = 1; // stale: rotate capital
      else if (age > 900) sellFraction = 1; // hard time exit

      if (sellFraction > 0) {
        const amount = sellFraction >= 1 ? pos.token_amount : pos.token_amount / 2n;
        if (amount > 0n) orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 1500 });
        if (sellFraction >= 1) heldInfo.delete(mint);
      }
    }

    // ---- entries ----
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Pace check: need ~20 distinct round trips inside the window. If we are
    // behind pace, relax quality thresholds a notch (sizing stays small).
    const elapsed = batch.slot - firstBatchSlot;
    const behindPace = elapsed > 30000 && everBought.size < 20 && everBought.size < elapsed / 2700;

    interface Cand { mint: string; score: number; stake: bigint }
    const cands: Cand[] = [];
    const minReal = behindPace ? 1.2 : 3.0;
    const minTrades = behindPace ? 12 : 30;
    const minBuyers = behindPace ? 8 : 12;
    const minWinBuy = behindPace ? 0.7 : 1.5;
    const minFlowRatio = behindPace ? 1.6 : 2.5;
    if (slotsFree > 0) {
      for (const mint of touched) {
        if (everBought.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!c || !curve || curve.complete) continue;
        const age = batch.slot - c.firstSlot;
        if (age < 20 || age > 2500) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < minReal) continue;
        if (c.trades < minTrades || c.buyers.size < minBuyers) continue;
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (p <= 0 || c.firstPrice <= 0) continue;
        const runup = p / c.firstPrice;
        if (runup < 1.15 || runup > 2.0) continue;
        if (p < c.peakPrice * 0.82) continue;
        let ref = 0;
        for (const m of c.marks) { if (m.slot <= batch.slot - 200) ref = m.price; else break; }
        if (ref > 0 && p / ref < 1.04) continue;
        let winBuy = 0, winSell = 0, biggest = 0;
        const winBuyers = new Set<string>();
        for (const f of c.flow) {
          if (f.buy) { winBuy += f.sol; winBuyers.add(f.user); if (f.sol > biggest) biggest = f.sol; }
          else winSell += f.sol;
        }
        if (winBuy < minWinBuy) continue;
        if (winBuy < winSell * minFlowRatio + 0.15) continue;
        if (winBuyers.size < (behindPace ? 6 : 10)) continue;
        if (biggest > winBuy * 0.5) continue;
        const cap = state.maxBuyLamports(mint);
        let stake = (cap * 92n) / 100n;
        if (stake > MAX_STAKE) stake = MAX_STAKE;
        if (stake < MIN_STAKE) continue;
        const score = Math.log10(realSol + 1) * 2 + Math.min(winBuy / (winSell + 0.1), 6)
          + Math.min(winBuyers.size, 20) / 10 + Math.min(runup, 2.5) / 2;
        cands.push({ mint, score, stake });
      }
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    for (const cand of cands) {
      if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (free < cand.stake + tx) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: cand.stake, max_slippage_bps: 800 });
      everBought.add(cand.mint);
      free -= cand.stake + tx;
      slotsFree -= 1;
    }
    return orders;
  },
});
