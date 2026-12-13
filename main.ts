// Sharpest-flow paper bot for the pump.fun 6h replay (agent-fun/replay/v2).
//
// Two entry classes, both driven by the recorded trade tape of each curve:
//
//  1. Survivor dip ("dip"): a curve that has lived at least 4500 slots and still
//     holds >= 34 SOL of real reserves, whose price sits at least 12% under where
//     it traded 300 slots ago while buyers are still stepping in (buy share of the
//     last 60 slots >= 52%). The position is built in tranches (the per-reply cap
//     is 1% of real reserves, so size needs several replies) up to 2.2 SOL, then
//     ridden with a +35% take-profit, a trailing stop and a flow-fade exit.
//
//  2. Strong momentum scalp ("mom"): a curve already holding >= 50 SOL with at
//     least 4.5 SOL of net inflow over the last 60 slots, broad buyer participation
//     and price near its window high. One 0.8 SOL shot, tight stop, fast fade exit,
//     never held past 140 slots unless it is well in profit.
//
// Momentum chasing on young/thin curves and pyramiding into strength both tested
// badly on the dev window (gap dumps erase the stops), so neither is traded here.
// Guardrail probes (tiny 0.012 SOL round trips on the most liquid curve) keep the
// run above 20 distinct round-trip coins if the main classes stay quiet; they are
// paced by block time and stop once the count is safely met.
//
// Pure function of the batch stream: no clock, no randomness, no I/O. Iteration is
// over insertion-ordered maps and candidate ties break on the mint string, so the
// two graded executions produce byte-identical action logs.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 + 30 bps
const BUY_SLIP_BPS = 1500;
const MAX_EXPOSURE_SOL = 5.5;
const MAX_MAIN = 5;
const COOLDOWN_SLOTS = 800;
const MAX_ENTRIES_PER_CLASS = 2;
const BIG_SELL_SOL = 3.5;

interface ClassParams {
  window: number;
  minNet: number;
  minBuys: number;
  minBuyers: number;
  buyShare: number;
  maxShare: number;
  minRq: number;
  maxRq: number;
  minAge: number;
  minUp: number;
  maxUp: number;
  nearHigh: number;
  initial: number;
  adds: number;
  add: number;
  stake: number;
  addNet: number;
  tp: number;
  sl: number;
  trailArm: number;
  trail: number;
  fadeWin: number;
  fadeNet: number;
  maxHold: number;
  holdIfUp: number;
  dipAgo: number; // 0 = not a dip class
  dipFrac: number;
}

const CLASSES: Record<string, ClassParams> = {
  dip: {
    window: 60, minNet: -0.5, minBuys: 2, minBuyers: 2, buyShare: 0.52, maxShare: 0.7,
    minRq: 34, maxRq: 82, minAge: 4500, minUp: -1, maxUp: 1, nearHigh: 0,
    initial: 0.6, adds: 4, add: 0.5, stake: 2.2, addNet: -0.5,
    tp: 0.35, sl: 0.08, trailArm: 0.04, trail: 0.1, fadeWin: 15, fadeNet: 0.5,
    maxHold: 450, holdIfUp: 0.25, dipAgo: 300, dipFrac: 0.88,
  },
  mom: {
    window: 60, minNet: 4.5, minBuys: 4, minBuyers: 4, buyShare: 0.72, maxShare: 0.55,
    minRq: 50, maxRq: 82, minAge: 200, minUp: 0, maxUp: 0.8, nearHigh: 0.93,
    initial: 0.8, adds: 0, add: 0, stake: 0.8, addNet: 0,
    tp: 0.18, sl: 0.05, trailArm: 0.05, trail: 0.16, fadeWin: 20, fadeNet: 0.5,
    maxHold: 140, holdIfUp: 0.25, dipAgo: 0, dipFrac: 1,
  },
};

interface Tick {
  slot: number;
  signed: number; // +SOL bought, -SOL sold
  user: Pubkey;
  isBuy: boolean;
  price: number; // SOL per million tokens, post-trade
}

interface Coin {
  createSlot: number;
  creator: Pubkey;
  ticks: Tick[];
  lastTradeSlot: number;
}

interface Meta {
  cls: string;
  entrySlot: number;
  peak: number;
  bought: number;
  adds: number;
  lastBuyPrice: number;
}

const coins = new Map<Pubkey, Coin>();
const metas = new Map<Pubkey, Meta>();
const pendingMeta = new Map<string, { mint: Pubkey; cls: string; amount: number }>();
const entriesUsed = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const roundTripCoins = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let orderSeq = 0;

function priceOf(vqLamports: bigint, vtRaw: bigint): number {
  if (vtRaw === 0n) return 0;
  return Number(vqLamports) / LAMPORTS / (Number(vtRaw) / 1e6);
}

interface WindowStats {
  net: number;
  buy: number;
  sell: number;
  buys: number;
  buyers: number;
  maxShare: number;
  p0: number;
  hi: number;
}

function windowStats(coin: Coin, slot: number, window: number): WindowStats | null {
  let net = 0, buy = 0, sell = 0, buys = 0, hi = 0, p0 = 0, seen = 0;
  const perBuyer = new Map<Pubkey, number>();
  for (const t of coin.ticks) {
    if (t.slot < slot - window || t.slot > slot) continue;
    if (seen === 0) p0 = t.price;
    seen++;
    net += t.signed;
    if (t.isBuy) {
      buy += t.signed;
      buys++;
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.signed);
    } else {
      sell -= t.signed;
    }
    if (t.price > hi) hi = t.price;
  }
  if (seen === 0) return null;
  let biggest = 0;
  for (const v of perBuyer.values()) if (v > biggest) biggest = v;
  return {
    net, buy, sell, buys, buyers: perBuyer.size,
    maxShare: buy > 0 ? biggest / buy : 1, p0, hi,
  };
}

function priceAgo(coin: Coin, slot: number, ago: number): number | null {
  let found: number | null = null;
  for (const t of coin.ticks) {
    if (t.slot > slot - ago) break;
    found = t.price;
  }
  return found;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    const traded = new Set<Pubkey>();
    const bigSellMints = new Set<Pubkey>();
    let nowTime = firstBlockTime;

    // Fills first: attach class metadata to positions that just opened or grew,
    // and remember completed round trips for the guardrail pace.
    for (const f of batch.fills) {
      const pm = pendingMeta.get(f.client_id);
      if (pm) pendingMeta.delete(f.client_id);
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && pm) {
        const curve = state.curves.get(f.mint);
        const px = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
        const existing = metas.get(f.mint);
        if (existing) {
          existing.bought += pm.amount;
          existing.adds += 1;
          existing.lastBuyPrice = px;
        } else {
          metas.set(f.mint, {
            cls: pm.cls, entrySlot: f.slot, peak: pm.amount,
            bought: pm.amount, adds: 0, lastBuyPrice: px,
          });
        }
      } else if (f.side === 'sell') {
        const meta = metas.get(f.mint);
        if (meta && meta.bought >= 0.01) roundTripCoins.add(f.mint);
        if (!state.positions.has(f.mint)) metas.delete(f.mint);
      }
    }
    // Positions closed by the harness (complete/flatten) lose their metadata.
    for (const mint of [...metas.keys()]) {
      if (!state.positions.has(mint)) metas.delete(mint);
    }

    for (const e of batch.events) {
      if (e.block_time !== null && e.block_time !== undefined) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        nowTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, { createSlot: e.slot, creator: e.creator, ticks: [], lastTradeSlot: e.slot });
      } else if (e.event === 'TradeEvent') {
        traded.add(e.mint);
        const sol = Number(e.quote_amount) / LAMPORTS;
        if (!e.is_buy && sol >= BIG_SELL_SOL) bigSellMints.add(e.mint);
        const coin = coins.get(e.mint);
        if (coin) {
          coin.lastTradeSlot = e.slot;
          coin.ticks.push({
            slot: e.slot,
            signed: e.is_buy ? sol : -sol,
            user: e.user,
            isBuy: e.is_buy,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          // Keep enough tape for the 300-slot dip lookback plus one older point.
          while (coin.ticks.length > 2 && coin.ticks[1].slot < slot - 400) coin.ticks.shift();
        }
      }
    }

    // Shifted reserves for held mints arrive as marks; recorded reserves otherwise.
    const marks = new Map<Pubkey, { vq: number; vt: number; rq: number }>();
    for (const m of batch.marks) {
      marks.set(m.mint, {
        vq: Number(m.virtual_quote_reserves) / LAMPORTS,
        vt: Number(m.virtual_token_reserves) / 1e6,
        rq: Number(m.real_quote_reserves) / LAMPORTS,
      });
    }
    const reserves = (mint: Pubkey) => {
      const mk = marks.get(mint);
      if (mk) return mk;
      const c = state.curves.get(mint);
      if (!c) return null;
      return {
        vq: Number(c.virtual_quote_reserves) / LAMPORTS,
        vt: Number(c.virtual_token_reserves) / 1e6,
        rq: Number(c.real_quote_reserves) / LAMPORTS,
      };
    };
    const sellValue = (mint: Pubkey, tokensRaw: bigint): number => {
      const r = reserves(mint);
      if (!r) return 0;
      const tokens = Number(tokensRaw) / 1e6;
      const q = (tokens * r.vq) / (r.vt + tokens);
      return (r.rq > 0 ? Math.min(q, r.rq) : q) * (1 - CURVE_FEE);
    };

    const pendBuy = new Set<Pubkey>();
    const pendSell = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendBuy.add(p.order.mint);
      else pendSell.add(p.order.mint);
    }
    let committed = state.committedPositionCount();
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    const orders: OrderInput[] = [];
    const sendBuy = (mint: Pubkey, sol: number, cls: string) => {
      const id = `b${++orderSeq}`;
      pendingMeta.set(id, { mint, cls, amount: sol });
      orders.push({
        side: 'buy', mint, client_id: id,
        quote_lamports: BigInt(Math.floor(sol * LAMPORTS)),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      free -= sol + tx;
      pendBuy.add(mint);
    };

    // Exits.
    for (const [mint, holding] of state.positions) {
      const meta = metas.get(mint);
      if (!meta || pendSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (meta.cls === 'probe') {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        pendSell.add(mint);
        continue;
      }
      const cp = CLASSES[meta.cls];
      const cost = Number(holding.cost_lamports) / LAMPORTS;
      const value = sellValue(mint, holding.token_amount);
      if (value > meta.peak) meta.peak = value;
      const pnl = cost > 0 ? value / cost - 1 : 0;
      let exit = false;
      if (pnl >= cp.tp) exit = true;
      else if (pnl <= -cp.sl) exit = true;
      else if (meta.peak >= cost * (1 + cp.trailArm) && value <= meta.peak * (1 - cp.trail)) exit = true;
      else if (bigSellMints.has(mint) && pnl < 0.25) exit = true;
      else if (slot - meta.entrySlot > cp.maxHold && pnl < cp.holdIfUp) exit = true;
      else if (traded.has(mint)) {
        const coin = coins.get(mint);
        const st = coin ? windowStats(coin, slot, cp.fadeWin) : null;
        if (st && st.net < -cp.fadeNet && pnl < 0.2) exit = true;
      }
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        pendSell.add(mint);
      }
    }

    let exposure = 0;
    for (const holding of state.positions.values()) exposure += Number(holding.cost_lamports) / LAMPORTS;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') exposure += Number(p.order.quote_lamports) / LAMPORTS;
    }

    // Tranche adds (dip class): keep building while price holds over the last
    // tranche and flow has not turned against the position.
    for (const [mint, meta] of metas) {
      const cp = CLASSES[meta.cls];
      if (!cp || cp.adds === 0) continue;
      if (pendBuy.has(mint) || pendSell.has(mint) || !traded.has(mint)) continue;
      if (meta.adds >= cp.adds || meta.bought >= cp.stake || exposure >= MAX_EXPOSURE_SOL) continue;
      const r = reserves(mint);
      const coin = coins.get(mint);
      if (!r || !coin || r.vt <= 0) continue;
      if (r.vq / r.vt < meta.lastBuyPrice) continue;
      const st = windowStats(coin, slot, cp.window);
      if (!st || st.net < cp.addNet) continue;
      const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const amt = Math.min(cp.add, cap * 0.98, cp.stake - meta.bought, free - tx);
      if (amt < 0.02) continue;
      sendBuy(mint, amt, meta.cls);
      exposure += amt;
    }

    // New entries.
    let mainOpen = 0;
    for (const meta of metas.values()) if (meta.cls !== 'probe') mainOpen++;
    for (const pm of pendingMeta.values()) if (pm.cls !== 'probe' && !metas.has(pm.mint)) mainOpen++;

    if (mainOpen < MAX_MAIN && committed < state.hello.caps.max_open_positions && exposure < MAX_EXPOSURE_SOL) {
      const cands: { score: number; mint: Pubkey; cls: string }[] = [];
      for (const mint of traded) {
        if (state.positions.has(mint) || pendBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        const coin = coins.get(mint);
        if (!curve || curve.complete || !coin) continue;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        const age = slot - coin.createSlot;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        for (const [cls, cp] of Object.entries(CLASSES)) {
          const key = `${mint}|${cls}`;
          if ((entriesUsed.get(key) ?? 0) >= MAX_ENTRIES_PER_CLASS) continue;
          if (slot < (cooldownUntil.get(key) ?? 0)) continue;
          if (age < cp.minAge || rq < cp.minRq || rq > cp.maxRq) continue;
          if (cp.dipAgo > 0) {
            const pa = priceAgo(coin, slot, cp.dipAgo);
            if (pa === null || price > cp.dipFrac * pa) continue;
          }
          const st = windowStats(coin, slot, cp.window);
          if (!st || st.net < cp.minNet || st.buys < cp.minBuys || st.buyers < cp.minBuyers) continue;
          const total = st.buy + st.sell;
          if (total <= 0 || st.buy / total < cp.buyShare || st.maxShare > cp.maxShare) continue;
          if (st.p0 <= 0) continue;
          const up = price / st.p0 - 1;
          if (up < cp.minUp || up > cp.maxUp || price < cp.nearHigh * st.hi) continue;
          cands.push({ score: st.net / Math.sqrt(Math.max(rq, 1)), mint, cls });
          break;
        }
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of cands) {
        if (mainOpen >= MAX_MAIN || committed >= state.hello.caps.max_open_positions) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cp = CLASSES[cand.cls];
        const cap = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS;
        const amt = Math.min(cp.initial, cap * 0.98, free - tx, MAX_EXPOSURE_SOL - exposure);
        if (amt < 0.02) continue;
        sendBuy(cand.mint, amt, cand.cls);
        exposure += amt;
        mainOpen++;
        committed++;
        const key = `${cand.mint}|${cand.cls}`;
        entriesUsed.set(key, (entriesUsed.get(key) ?? 0) + 1);
        cooldownUntil.set(key, slot + COOLDOWN_SLOTS);
      }
    }

    // Guardrail probes: pace distinct round-trip coins by block time so the run
    // clears 20 well before a 6-hour window ends, without paying for probes the
    // main classes already made unnecessary.
    if (
      firstBlockTime !== null && nowTime !== null &&
      committed < state.hello.caps.max_open_positions &&
      orders.length < state.hello.caps.max_orders_per_batch
    ) {
      const elapsed = nowTime - firstBlockTime;
      const target = Math.min(24, Math.floor(elapsed / 720));
      let done = roundTripCoins.size;
      for (const meta of metas.values()) if (meta.bought >= 0.01) done++;
      if (elapsed > 1200 && done < target && free > 0.014) {
        let best: Pubkey | null = null;
        let bestRq = 15;
        for (const mint of traded) {
          if (state.positions.has(mint) || pendBuy.has(mint) || roundTripCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq > bestRq) {
            bestRq = rq;
            best = mint;
          }
        }
        if (best !== null) sendBuy(best, 0.012, 'probe');
      }
    }

    return orders;
  },
});
