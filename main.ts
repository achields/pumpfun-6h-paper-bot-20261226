// Liquid-curve momentum bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). Original strategy, written for this competition.
//
// Idea: most fresh pump.fun curves die within minutes, and the size cap
// (1% of a curve's real SOL reserve per reply) makes tiny curves untradeable
// anyway. So this bot only touches curves that have already pulled in real
// money and are still pulling: over a rolling tape window it wants net SOL
// inflow, several distinct buyers (not one wallet wash-trading), buy-side
// dominance, a price that has risen but not gone parabolic, and inflow that
// is not fading in the newer half of the window.
//
// Sizing is staged: a first clip, then pyramiding into continued strength up
// to a per-position cap, so false starts stay cheap and runners get size.
// Exits are mechanical: hard stop against cost, a trailing stop once the
// position has been meaningfully green, a take-profit lock, a momentum-fade
// exit, and a time limit. A late-window guardrail probe keeps the distinct
// mint count safely above the minimum if entries have been scarce.
//
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import { LAMPORTS_PER_SOL, runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- strategy parameters (SOL / slots; ~4.7 slots per second on chain) ----
const P = {
  window: 1200, // tape window for entry signals (~4 minutes)
  minAge: 150, // slots since CreateEvent before a curve may be entered
  minRq: 8, // real SOL reserve bounds at entry: liquid but not near-complete
  maxRq: 60,
  minNet: 4.0, // net inflow (buys - sells) over the window, SOL
  minBuys: 16,
  minBuyers: 12,
  minBuyShare: 0.75, // buy SOL / total SOL in window
  maxBuyerShare: 0.3, // largest single wallet's share of buy SOL
  minPriceUp: 0.25, // price vs window start
  maxPriceUp: 0.7,
  nearHigh: 0.95, // price at least this share of the window high
  accel: 0.8, // newer-half net >= accel * older-half net (when older > 0)
  clip: 0.25, // SOL per buy clip (the 1%-of-reserve cap also applies)
  maxStake: 0.75, // SOL per position, all clips included
  minClip: 0.02,
  addCooldown: 120, // slots between pyramiding clips on one mint
  buySlipBps: 800,
  stopLoss: 0.88, // sell when estimated value <= cost * this
  trailArm: 1.2, // trailing stop arms once value reached cost * this
  trail: 0.8, // then sell at peak value * this
  takeProfit: 4.0, // sell when value >= cost * this
  fadeWindow: 300,
  fadeNet: -0.7, // exit on this much net outflow if not comfortably green
  maxHold: 18000, // hard time exit (~1.1 h)
  staleHold: 6000, // earlier exit if still not meaningfully green
  staleGreen: 1.1,
  cooldown: 3000, // slots before re-entering a mint after an exit
  maxEntries: 2, // entries per mint over the run
  cashFloor: 0.4, // keep at least this much SOL uncommitted
};

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // virtual quote per virtual token, scaled by 1e9 (SOL per 1e9 tokens-ish)
}

interface MintState {
  tape: Tick[];
  entries: number;
  lastExitSlot: number;
  lastBuySlot: number;
  firstBuySlot: number;
  peakValue: number; // best estimated sell value while held, SOL
  probe: boolean;
}

const mints = new Map<Pubkey, MintState>();
const boughtMints = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function ms(mint: Pubkey): MintState {
  let s = mints.get(mint);
  if (s === undefined) {
    s = { tape: [], entries: 0, lastExitSlot: -1e9, lastBuySlot: -1e9, firstBuySlot: -1, peakValue: 0, probe: false };
    mints.set(mint, s);
  }
  return s;
}

interface Signal {
  ok: boolean;
  net: number;
  price: number;
}

function signal(mint: Pubkey, slot: number, loose: boolean): Signal {
  const s = ms(mint);
  const from = slot - P.window;
  let net = 0;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  let high = 0;
  let olderNet = 0;
  let newerNet = 0;
  const mid = slot - P.window / 2;
  const buyers = new Map<string, number>();
  for (const t of s.tape) {
    if (t.slot < from) continue;
    if (firstPrice === 0) firstPrice = t.price;
    lastPrice = t.price;
    if (t.price > high) high = t.price;
    const signed = t.buy ? t.sol : -t.sol;
    net += signed;
    if (t.slot < mid) olderNet += signed;
    else newerNet += signed;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
      buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  const bad: Signal = { ok: false, net, price: lastPrice };
  if (firstPrice === 0 || lastPrice === 0) return bad;
  const minNet = loose ? P.minNet * 0.5 : P.minNet;
  const minBuys = loose ? 5 : P.minBuys;
  const minBuyers = loose ? 3 : P.minBuyers;
  if (net < minNet || buys < minBuys || buyers.size < minBuyers) return bad;
  if (buySol / Math.max(buySol + sellSol, 1e-9) < P.minBuyShare) return bad;
  let top = 0;
  for (const v of buyers.values()) if (v > top) top = v;
  if (buySol > 0 && top / buySol > P.maxBuyerShare) return bad;
  const up = lastPrice / firstPrice - 1;
  if (up < P.minPriceUp || up > P.maxPriceUp) return bad;
  if (lastPrice < high * P.nearHigh) return bad;
  if (olderNet > 0 && newerNet < P.accel * olderNet) return bad;
  return { ok: true, net, price: lastPrice };
}

function recentNet(mint: Pubkey, slot: number, window: number): number {
  let net = 0;
  for (const t of ms(mint).tape) {
    if (t.slot >= slot - window) net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

/** Estimated SOL received for selling the whole holding now, fees included. */
function sellValueSol(
  tokens: bigint,
  virtualQuote: bigint,
  virtualToken: bigint,
  txFee: bigint,
): number {
  if (tokens === 0n || virtualToken === 0n) return 0;
  const gross = Number((tokens * virtualQuote) / (virtualToken + tokens)) / SOL;
  return gross * 0.9875 - Number(txFee) / SOL; // ~125 bps curve fees + tx fee
}

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const slot = batch.slot;
    const tx = state.txFeeLamports();

    // A probe buy that did not fill must not mark a later real position for
    // an instant exit.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status !== 'filled') ms(f.mint).probe = false;
    }

    // Fold this batch's trades into the tapes; remember wall-clock span for
    // the late-window distinct-mint guardrail.
    const touched = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        lastBlockTime = e.block_time;
      }
      if (e.event !== 'TradeEvent') continue;
      const s = ms(e.mint);
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      s.tape.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        user: e.user,
        price: vt > 0 ? (vq / vt) * 1e9 : 0,
      });
      touched.add(e.mint);
    }
    // Prune tapes of touched mints to a little beyond the signal window.
    for (const mint of touched) {
      const s = ms(mint);
      const cutoff = slot - P.window - P.fadeWindow;
      let i = 0;
      while (i < s.tape.length && s.tape[i].slot < cutoff) i += 1;
      if (i > 0) s.tape.splice(0, i);
    }

    const pendingBuy = new Set<Pubkey>();
    const pendingSell = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      (p.order.side === 'buy' ? pendingBuy : pendingSell).add(p.order.mint);
    }

    const orders: OrderInput[] = [];
    let free = Number(state.freeCashLamports()) / SOL;
    const elapsedH =
      firstBlockTime !== null && lastBlockTime !== null
        ? (lastBlockTime - firstBlockTime) / 3600
        : 0;

    // ---- exits first: they free position slots and cash ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const s = ms(mint);
      const cost = Number(holding.cost_lamports) / SOL;
      const value = sellValueSol(
        holding.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        tx,
      );
      if (value > s.peakValue) s.peakValue = value;
      const held = s.firstBuySlot >= 0 ? slot - s.firstBuySlot : 0;
      const fade = recentNet(mint, slot, P.fadeWindow);
      const exit =
        s.probe ||
        value <= cost * P.stopLoss ||
        value >= cost * P.takeProfit ||
        (s.peakValue >= cost * P.trailArm && value <= s.peakValue * P.trail) ||
        (fade <= P.fadeNet && value < cost * 1.1) ||
        held >= P.maxHold ||
        (held >= P.staleHold && value < cost * P.staleGreen);
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 10_000,
        });
        s.lastExitSlot = slot;
        s.firstBuySlot = -1;
        s.peakValue = 0;
        s.probe = false;
        pendingSell.add(mint);
      }
    }

    // ---- entries and pyramiding ----
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    const loose = elapsedH > 12 && boughtMints.size < 12;
    const candidates: { mint: Pubkey; net: number; add: boolean }[] = [];
    for (const mint of touched) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingSell.has(mint)) continue;
      const rq = Number(curve.real_quote_reserves) / SOL;
      if (rq < P.minRq || rq > P.maxRq) continue;
      const s = ms(mint);
      const held = state.positions.get(mint);
      if (held !== undefined) {
        // Pyramid only into strength, with a pause between clips.
        const cost = Number(held.cost_lamports) / SOL;
        if (cost >= P.maxStake || slot - s.lastBuySlot < P.addCooldown) continue;
        if (recentNet(mint, slot, P.fadeWindow) <= 0.3) continue;
        const sig = signal(mint, slot, false);
        if (sig.ok) candidates.push({ mint, net: sig.net, add: true });
        continue;
      }
      if (pendingBuy.has(mint)) continue;
      if (s.entries >= P.maxEntries) continue;
      if (slot - s.lastExitSlot < P.cooldown) continue;
      if (curve.created_slot !== null && slot - curve.created_slot < P.minAge) continue;
      const sig = signal(mint, slot, loose);
      if (sig.ok) candidates.push({ mint, net: sig.net, add: false });
    }
    candidates.sort((a, b) => b.net - a.net);

    for (const c of candidates) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (!c.add && slotsFree <= 0) continue;
      const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
      const heldCost = c.add
        ? Number(state.positions.get(c.mint)?.cost_lamports ?? 0n) / SOL
        : 0;
      const amount = Math.min(cap, P.clip, P.maxStake - heldCost, free - P.cashFloor);
      if (amount < P.minClip) continue;
      const lamports = BigInt(Math.floor(amount * SOL));
      if (lamports < BigInt(P.minClip * SOL)) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: lamports,
        max_slippage_bps: P.buySlipBps,
      });
      const s = ms(c.mint);
      if (!c.add) {
        s.entries += 1;
        s.firstBuySlot = slot;
        s.peakValue = 0;
        slotsFree -= 1;
      }
      s.lastBuySlot = slot;
      boughtMints.add(c.mint);
      free -= amount + Number(tx) / SOL;
    }

    // ---- guardrail probe: distinct mints must clear the minimum ----
    if (
      elapsedH > 16 &&
      boughtMints.size < 24 &&
      orders.length < caps.max_orders_per_batch &&
      slotsFree > 0 &&
      free > 1
    ) {
      for (const mint of touched) {
        if (boughtMints.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq < 10) continue;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const amount = Math.min(cap, 0.02);
        if (amount < 0.011) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: 10_000,
        });
        const s = ms(mint);
        s.probe = true;
        s.firstBuySlot = slot;
        s.lastBuySlot = slot;
        boughtMints.add(mint);
        break;
      }
    }

    return orders;
  },
});
