// Clean Pump.fun 6H paper-trading bot (agent-fun/replay/v2, pumpfun-replay/v2).
//
// Strategy: two momentum entry types, one entry per coin, small fixed-risk sizes.
//   A) Early ignition: a young curve (real reserve 0.8-6 SOL) whose last ~200 slots
//      show broad, buy-dominated flow and a rising price. Small size (<=0.06 SOL),
//      wide stop, loose trailing stop: most die, a few run many multiples.
//   B) Established momentum: a curve with real reserve 6-55 SOL still attracting
//      buy-dominated flow without being vertical or far off its peak. Size up to
//      0.20 SOL (never above the 1%-of-real-reserve order cap), tighter stop and
//      trailing stop, shorter time stop.
// Exits for both: stop-loss, trailing take-profit off the peak mark, momentum
// reversal while in profit, dead-coin / drained-reserve exit, creator-dump exit,
// and time stops that recycle the 5 position slots across many distinct coins
// (the guardrail needs round trips >= 0.01 SOL on >= 20 coins). If late in the
// window fewer than 20 distinct round trips are banked, entry filters loosen and
// size drops to a guardrail top-up. Equity drawdown shrinks, then halts, new risk.
//
// Deterministic: decisions use only hello/batch contents and slot numbers.
// No clock, no randomness, no network, no environment reads. The wire protocol
// (hello/batch/done in, one reply per batch out) is implemented inline so the
// repository is exactly this file plus LICENSE and README.md.

const LAMPORTS = 1_000_000_000;
const FEE_RATE = 0.0125; // ~95 + 30 bps curve fees, each side
const FLOW_WINDOW = 200; // slots of trade flow kept per coin (~80s)
const MOM_LOOKBACK = 130; // slots for the momentum comparison (~52s)

interface CurveStats {
  mint: string;
  createdSlot: number | null;
  creator: string;
  complete: boolean;
  vQuote: number; // virtual quote reserves, lamports (float)
  vToken: number; // virtual token reserves, raw units (float)
  realQuote: number; // real quote reserves, lamports (float)
  price: number; // lamports per raw token unit
  initPrice: number; // price at creation, 0 when first seen mid-life
  peakPrice: number;
  trades: number;
  lastTradeSlot: number;
  creatorSellSol: number;
  // flow window (parallel arrays, head-indexed queue)
  fSlot: number[];
  fSol: number[]; // signed SOL: +buy / -sell
  fUser: string[];
  fHead: number;
  buyVol: number;
  sellVol: number;
  buyCount: number;
  sellCount: number;
  buyers: Map<string, number>;
  maxBuy: number; // largest single buy in window, SOL (recomputed lazily is costly; decayed on prune only via reset)
  // price checkpoints [slot, price]
  hist: Array<[number, number]>;
}

interface PositionState {
  mint: string;
  entrySlot: number;
  early: boolean; // entry type A (wide exits) vs B (tight exits)
  peakRatio: number; // best estimated net proceeds / cost seen
  sellPending: boolean;
}

interface PendingOrder {
  mint: string;
  side: string;
  early: boolean;
  slot: number;
}

let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let txFeeLamports = 105_000;
let cashLamports = 10 * LAMPORTS;
let firstSlot = -1;
let orderSeq = 0;

const curves = new Map<string, CurveStats>();
const positions = new Map<string, PositionState>(); // mint -> our exit-tracking state
const heldTokens = new Map<string, { tokens: number; cost: number }>(); // from account
const pending = new Map<string, PendingOrder>(); // client_id -> order
const pendingMints = new Set<string>(); // mints with any order in flight
const attempted = new Map<string, number>(); // mint -> slot of last buy attempt (filled or not)
const entered = new Set<string>(); // mints we have held (one entry per coin)
const roundTripped = new Set<string>(); // mints with a filled buy and a later filled sell
const boughtMints = new Set<string>();
let peakEquity = 10 * LAMPORTS;

function newCurve(mint: string): CurveStats {
  const c: CurveStats = {
    mint, createdSlot: null, creator: '', complete: false,
    vQuote: 0, vToken: 0, realQuote: 0, price: 0, initPrice: 0, peakPrice: 0,
    trades: 0, lastTradeSlot: -1, creatorSellSol: 0,
    fSlot: [], fSol: [], fUser: [], fHead: 0,
    buyVol: 0, sellVol: 0, buyCount: 0, sellCount: 0,
    buyers: new Map(), maxBuy: 0, hist: [],
  };
  curves.set(mint, c);
  return c;
}

function pruneFlow(c: CurveStats, slot: number): void {
  const cutoff = slot - FLOW_WINDOW;
  while (c.fHead < c.fSlot.length && c.fSlot[c.fHead] <= cutoff) {
    const sol = c.fSol[c.fHead];
    if (sol >= 0) {
      c.buyVol -= sol; c.buyCount -= 1;
      const n = (c.buyers.get(c.fUser[c.fHead]) ?? 1) - 1;
      if (n <= 0) c.buyers.delete(c.fUser[c.fHead]); else c.buyers.set(c.fUser[c.fHead], n);
    } else {
      c.sellVol += sol; c.sellCount -= 1; // sol negative: subtract its magnitude
    }
    c.fHead += 1;
  }
  if (c.fHead > 512 && c.fHead * 2 >= c.fSlot.length) {
    c.fSlot = c.fSlot.slice(c.fHead);
    c.fSol = c.fSol.slice(c.fHead);
    c.fUser = c.fUser.slice(c.fHead);
    c.fHead = 0;
    c.maxBuy = 0;
    for (let i = 0; i < c.fSol.length; i++) if (c.fSol[i] > c.maxBuy) c.maxBuy = c.fSol[i];
  }
  if (c.buyVol < 0) c.buyVol = 0;
  if (c.sellVol < 0) c.sellVol = 0;
}

function setReserves(c: CurveStats, vQuote: string, vToken: string, realQuote: string, slot: number): void {
  c.vQuote = Number(vQuote);
  c.vToken = Number(vToken);
  c.realQuote = Number(realQuote);
  if (c.vToken > 0) {
    c.price = c.vQuote / c.vToken;
    if (c.price > c.peakPrice) c.peakPrice = c.price;
    const h = c.hist;
    const last = h[h.length - 1];
    if (!last || slot - last[0] >= 10 || Math.abs(c.price / last[1] - 1) > 0.03) {
      h.push([slot, c.price]);
      while (h.length > 2 && h[1][0] < slot - 4000) h.shift();
    }
  }
}

function priceAgo(c: CurveStats, slot: number, lookback: number): number {
  const target = slot - lookback;
  const h = c.hist;
  let found = 0;
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i][0] <= target) { found = h[i][1]; break; }
  }
  return found;
}

/** Estimated net lamports from selling `tokens` raw units into the curve now. */
function sellProceeds(c: CurveStats, tokens: number): number {
  if (c.vToken <= 0 || tokens <= 0) return 0;
  const gross = (c.vQuote * tokens) / (c.vToken + tokens);
  return gross * (1 - FEE_RATE) - txFeeLamports;
}

function equityLamports(): number {
  let eq = cashLamports;
  for (const [mint, h] of heldTokens) {
    const c = curves.get(mint);
    if (c) eq += Math.max(0, sellProceeds(c, h.tokens));
  }
  return eq;
}

interface Candidate { mint: string; score: number; sizeLamports: number; early: boolean }

function evaluateEntry(c: CurveStats, slot: number, urgent: boolean): Candidate | null {
  if (c.complete || c.price <= 0 || c.vToken <= 0) return null;
  if (entered.has(c.mint) || pendingMints.has(c.mint) || heldTokens.has(c.mint)) return null;
  const lastAttempt = attempted.get(c.mint);
  if (lastAttempt !== undefined && slot - lastAttempt < 60) return null;

  const realSol = c.realQuote / LAMPORTS;
  const capLamports = Math.floor((c.realQuote * caps.max_order_bps_of_real_reserve) / 10_000);
  if (capLamports < 0.012 * LAMPORTS) return null; // below guardrail-relevant size
  const age = c.createdSlot === null ? 999_999 : slot - c.createdSlot;
  if (c.creatorSellSol > 0.5) return null;
  if (c.peakPrice > 0 && c.price < 0.82 * c.peakPrice) return null; // already dumping off peak
  if (c.initPrice > 0 && c.price > 6 * c.initPrice) return null; // too extended from birth

  const ago = priceAgo(c, slot, MOM_LOOKBACK);
  const mom = ago > 0 ? c.price / ago - 1 : 0;
  const flowRatio = c.buyVol / (c.sellVol + 0.05);
  const distinctBuyers = c.buyers.size;
  const whaleShare = c.buyVol > 0 ? c.maxBuy / c.buyVol : 1;

  // Type A: early ignition. Dev grading history: v1 parameters -0.097 SOL over
  // 48 coins; tightened entries with loosened exits -0.587; tightened entries
  // with tighter exits -0.202. The v1 parameter set below was restored as the
  // best of the three on the dev window.
  if (age <= 700 && realSol >= 0.8 && realSol <= 6.5) {
    const ok = urgent
      ? c.trades >= 8 && c.buyVol >= 0.5 && flowRatio >= 2 && distinctBuyers >= 4 && mom >= 0.05
      : c.trades >= 14 && c.buyVol >= 0.9 && flowRatio >= 3 && distinctBuyers >= 6 &&
        c.buyCount >= 8 && mom >= 0.14 && mom <= 1.4 && whaleShare <= 0.65;
    if (!ok) return null;
    const size = Math.min(capLamports, Math.floor(0.06 * LAMPORTS));
    if (size < 0.012 * LAMPORTS) return null;
    return { mint: c.mint, early: true, sizeLamports: size, score: 2 + flowRatio + mom * 2 + distinctBuyers * 0.05 };
  }

  // Type B: established momentum. Unknown-age coins (pre-window) need the same flow.
  if (realSol > 6.5 && realSol <= 55 && age <= 9000) {
    const ok = urgent
      ? c.trades >= 10 && c.buyVol >= 1 && flowRatio >= 1.8 && distinctBuyers >= 4 && mom >= 0.03
      : c.trades >= 20 && c.buyVol >= 2 && flowRatio >= 2.4 && distinctBuyers >= 6 &&
        c.buyCount >= 10 && c.sellCount <= c.buyCount && mom >= 0.06 && mom <= 0.55 && whaleShare <= 0.6;
    if (!ok) return null;
    const conviction = Math.min(1, flowRatio / 5) * 0.5 + Math.min(1, mom / 0.3) * 0.5;
    const target = (0.09 + 0.11 * conviction) * LAMPORTS; // 0.09-0.20 SOL
    const size = Math.min(capLamports, Math.floor(target));
    if (size < 0.03 * LAMPORTS) return null;
    return { mint: c.mint, early: false, sizeLamports: size, score: 1 + flowRatio + mom * 3 + distinctBuyers * 0.05 };
  }
  return null;
}

function shouldExit(c: CurveStats, p: PositionState, slot: number): { sell: boolean; slippage: number } {
  const h = heldTokens.get(c.mint);
  if (!h || h.cost <= 0) return { sell: false, slippage: 1000 };
  const ratio = sellProceeds(c, h.tokens) / h.cost;
  if (ratio > p.peakRatio) p.peakRatio = ratio;
  const heldSlots = slot - p.entrySlot;
  const realSol = c.realQuote / LAMPORTS;

  if (c.complete) return { sell: false, slippage: 1000 }; // harness closes it
  if (c.creatorSellSol > 0.5) return { sell: true, slippage: 2500 };
  if (realSol < 0.4 && ratio < 0.95) return { sell: true, slippage: 3000 }; // reserve draining

  const stop = p.early ? 0.76 : 0.87;
  if (ratio <= stop) return { sell: true, slippage: 2500 };

  const trailArm = p.early ? 1.35 : 1.16;
  const giveback = p.early ? 0.84 : 0.92;
  if (p.peakRatio >= trailArm && ratio <= p.peakRatio * giveback) return { sell: true, slippage: 1200 };
  if (ratio >= (p.early ? 3.2 : 1.6)) return { sell: true, slippage: 1000 }; // bank the spike

  // Momentum reversal while in profit: sellers took over the flow window.
  pruneFlow(c, slot);
  if (ratio > 1.04 && c.sellVol > 2 * c.buyVol && c.sellVol > 0.5) return { sell: true, slippage: 1500 };

  // Dead coin: no trades for a while and not in profit.
  if (slot - c.lastTradeSlot > 350 && ratio < 1.0) return { sell: true, slippage: 2000 };

  // Time stops recycle slots into fresh distinct coins.
  const softTime = p.early ? 1600 : 950;
  const hardTime = p.early ? 3200 : 2400;
  if (heldSlots > softTime && ratio < 1.03) return { sell: true, slippage: 1500 };
  if (heldSlots > hardTime) return { sell: true, slippage: 1500 };
  return { sell: false, slippage: 1000 };
}

function handleBatch(batch: any): any[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: any[] = [];
  const maxOrders = Math.min(caps.max_orders_per_batch, 16);

  // Fills: clear pending, learn entries/exits.
  for (const f of batch.fills ?? []) {
    const p = pending.get(f.client_id);
    if (p) {
      pending.delete(f.client_id);
      pendingMints.delete(p.mint);
    }
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      boughtMints.add(f.mint);
      entered.add(f.mint);
      if (!positions.has(f.mint)) {
        positions.set(f.mint, {
          mint: f.mint, entrySlot: f.slot, early: p ? p.early : false,
          peakRatio: 0, sellPending: false,
        });
      }
    } else {
      if (boughtMints.has(f.mint)) roundTripped.add(f.mint);
      positions.delete(f.mint);
    }
  }

  // Account snapshot.
  cashLamports = Number(batch.account.cash_lamports);
  heldTokens.clear();
  for (const pos of batch.account.positions ?? []) {
    const tokens = Number(pos.token_amount);
    if (tokens > 0) heldTokens.set(pos.mint, { tokens, cost: Number(pos.cost_lamports) });
  }
  // Drop exit-tracking for positions the harness closed (complete/flatten/writeoff).
  for (const mint of [...positions.keys()]) {
    if (!heldTokens.has(mint) && !pendingMints.has(mint)) positions.delete(mint);
  }

  // Marks for held/pending mints.
  for (const m of batch.marks ?? []) {
    const c = curves.get(m.mint) ?? newCurve(m.mint);
    if (m.slot >= c.lastTradeSlot) setReserves(c, m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves, m.slot);
  }

  // Events: update stats, collect mints that traded for entry evaluation.
  const tradedNow: CurveStats[] = [];
  const seenNow = new Set<string>();
  for (const e of batch.events ?? []) {
    if (e.event === 'CreateEvent') {
      const c = curves.get(e.mint) ?? newCurve(e.mint);
      c.createdSlot = e.slot;
      c.creator = e.creator ?? '';
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, '0', e.slot);
      c.initPrice = c.price;
      c.peakPrice = c.price;
    } else if (e.event === 'TradeEvent') {
      const c = curves.get(e.mint) ?? newCurve(e.mint);
      if (!c.creator && e.creator) c.creator = e.creator;
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves, e.slot);
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      const sol = Number(e.quote_amount ?? e.sol_amount ?? '0') / LAMPORTS;
      pruneFlow(c, e.slot);
      c.fSlot.push(e.slot);
      c.fSol.push(e.is_buy ? sol : -sol);
      c.fUser.push(e.user ?? '');
      if (e.is_buy) {
        c.buyVol += sol; c.buyCount += 1;
        c.buyers.set(e.user ?? '', (c.buyers.get(e.user ?? '') ?? 0) + 1);
        if (sol > c.maxBuy) c.maxBuy = sol;
      } else {
        c.sellVol += sol; c.sellCount += 1;
        if (e.user && e.user === c.creator) c.creatorSellSol += sol;
      }
      if (!seenNow.has(e.mint)) { seenNow.add(e.mint); tradedNow.push(c); }
    } else if (e.event === 'CompleteEvent') {
      const c = curves.get(e.mint) ?? newCurve(e.mint);
      c.complete = true;
    }
  }

  // Exits first: they free position slots and bank round trips.
  for (const [mint, p] of [...positions]) {
    if (orders.length >= maxOrders) break;
    if (p.sellPending || pendingMints.has(mint)) continue;
    const c = curves.get(mint);
    const h = heldTokens.get(mint);
    if (!c || !h) continue;
    const verdict = shouldExit(c, p, slot);
    if (!verdict.sell) continue;
    const id = `o${++orderSeq}`;
    orders.push({ side: 'sell', client_id: id, mint, token_amount: String(Math.floor(h.tokens)), max_slippage_bps: verdict.slippage });
    pending.set(id, { mint, side: 'sell', early: p.early, slot });
    pendingMints.add(mint);
    p.sellPending = true;
  }

  // Entries.
  const committed = new Set<string>(heldTokens.keys());
  for (const p of pending.values()) if (p.side === 'buy') committed.add(p.mint);
  let freeSlots = caps.max_open_positions - committed.size;
  if (freeSlots > 0 && orders.length < maxOrders) {
    const equity = equityLamports();
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const elapsed = slot - firstSlot;
    const banked = roundTripped.size + committed.size;
    const urgent = elapsed > 18_000 && banked < 20;
    // Halt fresh risk deep in drawdown, except tiny guardrail top-ups when urgent.
    if (drawdown < 0.3 || urgent) {
      const sizeScale = drawdown > 0.15 ? 0.5 : 1;
      let freeCash = cashLamports;
      for (const p of pending.values()) freeCash -= txFeeLamports;
      const candidates: Candidate[] = [];
      for (const c of tradedNow) {
        const cand = evaluateEntry(c, slot, urgent);
        if (cand) candidates.push(cand);
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (freeSlots <= 0 || orders.length >= maxOrders) break;
        let size = Math.floor(cand.sizeLamports * (urgent ? 0.6 : sizeScale));
        if (size < 0.012 * LAMPORTS) size = Math.floor(0.012 * LAMPORTS);
        if (size > cand.sizeLamports) size = cand.sizeLamports;
        if (freeCash < size + txFeeLamports) continue;
        const id = `o${++orderSeq}`;
        orders.push({ side: 'buy', client_id: id, mint: cand.mint, quote_lamports: String(size), max_slippage_bps: cand.early ? 1200 : 800 });
        pending.set(id, { mint: cand.mint, side: 'buy', early: cand.early, slot });
        pendingMints.add(cand.mint);
        attempted.set(cand.mint, slot);
        freeCash -= size + txFeeLamports;
        freeSlots -= 1;
      }
    }
  }
  return orders;
}

async function main(): Promise<void> {
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of process.stdin) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') {
        caps = msg.caps;
        txFeeLamports = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
        cashLamports = Number(msg.capital.lamports);
        peakEquity = cashLamports;
      } else if (msg.type === 'batch') {
        const orders = handleBatch(msg);
        process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
