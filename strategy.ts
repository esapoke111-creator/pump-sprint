// Selective momentum paper-trading strategy for the pump.fun bonding-curve replay.
//
// Idea: almost every pump.fun coin dies, so the bot only buys coins that already show broad,
// accelerating buy pressure on a curve with real SOL in it, starts tiny, and pyramids only into
// strength. Exits are fast: a hard stop against cost, a trailing stop once the position has been
// up, a flow-fade exit when recorded net flow turns sharply negative, and a time stop. Position
// size is capped well below the harness 1%-of-reserve order cap so one bad coin cannot hurt much,
// and total exposure is capped for drawdown control.
//
// The guardrail (a round trip of at least 0.01 SOL on at least 20 coins) is handled by pacing:
// the bot counts its own completed round trips against elapsed block time and, when behind pace,
// opens tiny probe round trips on liquid curves (buy, sell as soon as the buy lands). Probes are
// sized just above the 0.01 SOL minimum so they cost almost nothing in fees.
//
// Deterministic: no clock, no randomness; iteration only over insertion-ordered maps fed by the
// batch stream, and every tie is broken by first-seen order.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry signal window in slots. */
  window: number;
  /** Minimum net recorded inflow (buys minus sells, SOL) over the window. */
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  /** Price change over the window must sit inside [minUp, maxUp]. */
  minUp: number;
  maxUp: number;
  /** Price must be at least this share of the window high. */
  nearHigh: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Minimum slots since the CreateEvent before entry. */
  minAge: number;
  /** First buy, each add-on, and the per-position stake cap (SOL). */
  initialSol: number;
  addSol: number;
  stakeSol: number;
  /** Add only while net flow over the window is at least this (SOL). */
  addNetSol: number;
  /** Add only while close value is at least cost * (1 + addIfUp). */
  addIfUp: number;
  maxMain: number;
  maxExposureSol: number;
  /** Exits. */
  stopLoss: number;
  trail: number;
  trailArm: number;
  takeProfit: number;
  fadeWindow: number;
  fadeNetSol: number;
  maxHold: number;
  cooldown: number;
  maxEntries: number;
  buySlipBps: number;
  /** Entry filter: window sell SOL / buy SOL must be at most this. */
  maxSellRatio: number;
  /** Exit immediately when the coin's creator sells. */
  creatorExit: boolean;
  /** Guardrail pacing. */
  targetTrips: number;
  paceSecs: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 10,
  minNetSol: 8,
  minBuys: 6,
  minBuyers: 12,
  minUp: 0.08,
  maxUp: 0.5,
  nearHigh: 0.9,
  minRqSol: 3,
  maxRqSol: 45,
  minAge: 100,
  initialSol: 0.3,
  addSol: 0.3,
  stakeSol: 1.6,
  addNetSol: 0.5,
  addIfUp: 0,
  maxMain: 4,
  maxExposureSol: 4,
  stopLoss: 0.25,
  trail: 0.25,
  trailArm: 0.1,
  takeProfit: 0.6,
  fadeWindow: 40,
  fadeNetSol: 5,
  maxHold: 900,
  cooldown: 300,
  maxEntries: 2,
  buySlipBps: 2500,
  maxSellRatio: 1,
  creatorExit: false,
  targetTrips: 26,
  paceSecs: 19_800,
  probeSol: 0.02,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
  probe: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const buyCost = new Map<string, { mint: Pubkey; sol: number }>();
  let trips = 0;
  const tripCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const signal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        buyers.add(tr.user);
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || buyers.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (buySol > 0 && sellSol / buySol > p.maxSellRatio) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minUp || up > p.maxUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < netOld) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const creatorSold = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy') {
          buyCost.set(f.mint, { mint: f.mint, sol: Number(f.quote_lamports) / LAMPORTS });
        } else {
          const b = buyCost.get(f.mint);
          if (b !== undefined && b.sol >= 0.01 && !state.positions.has(f.mint)) {
            trips++;
            tripCoins.add(f.mint);
            buyCost.delete(f.mint);
          }
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          if (!e.is_buy && t.creator !== null && e.user === t.creator) creatorSold.add(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled && !h.probe) t.lastExit = now;
            else if (!h.filled && !h.probe) t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting || h.probe;
        if (!exit && p.creatorExit && creatorSold.has(mint)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value > cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(tapeOf(mint), now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (sellPending.has(mint) || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainCount = 0;
      let exposure = 0;
      for (const [mint, h] of held) {
        if (!h.probe) mainCount++;
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainCount >= p.maxMain) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!signal(t, now, rqSol)) continue;
          want = p.initialSol;
        } else {
          if (h.probe || h.exiting || !h.filled || h.invested >= p.stakeSol - 0.01) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * (1 + p.addIfUp)) continue;
          if (flow(t, now, p.window) < p.addNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.01) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastValue: 0, probe: false });
          t.entries++;
          slotsLeft--;
          mainCount++;
        } else {
          h.invested += amount;
        }
      }

      // Guardrail probes when round trips lag the pace.
      if (slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const need = Math.ceil(p.targetTrips * pace);
        if (tripCoins.size < need) {
          for (const mint of traded) {
            if (orders.length >= cap || slotsLeft <= 0) break;
            if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (tripCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < p.probeSol * 150) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            held.set(mint, { opened: now, peakValue: 0, invested: p.probeSol, exiting: false, filled: false, lastValue: 0, probe: true });
            free -= p.probeSol + tx;
            slotsLeft--;
            break;
          }
        }
      }
      return orders;
    },
  };
}
