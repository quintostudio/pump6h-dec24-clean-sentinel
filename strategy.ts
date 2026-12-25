import type {
  Batch,
  Bot,
  BotState,
  Fill,
  OrderInput,
  Pubkey,
  TradeEventRecord,
} from './vendor/makefun-bot.ts';
import { BPS, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

type Mode = 'none' | 'uptrend_pause' | 'whale_flush' | 'pacer';

interface Tick {
  slot: number;
  price: number;
  rqSol: number;
  isBuy: boolean;
  quoteSol: number;
}

interface CoinBook {
  seenCreate: boolean;
  creator: Pubkey | null;
  balances: Map<Pubkey, bigint>;
  ticks: Tick[];
  entrySlot: number;
  peakPnl: number;
  mode: Mode;
  pendingMode: Mode;
  entries: number;
  pacerDone: boolean;
  costLamports: bigint;
  feeBps: bigint;
}

export interface CleanPumpParams {
  upRqLo: number;
  upRqHi: number;
  upNet300Min: number;
  upNet30Lo: number;
  upNet30Hi: number;
  upSlipBps: number;
  upSizeSol: number;
  upTp: number;
  upSl: number;
  upMaxHold: number;
  flushRqLo: number;
  flushRqHi: number;
  flushNet30Max: number;
  flushNet300Min: number;
  flushSlipBps: number;
  flushSizeSol: number;
  flushTp: number;
  flushSl: number;
  flushMaxHold: number;
  maxCreatorRatio: number;
  maxTop10Ratio: number;
  minHoldersCheck: number;
  trailArm: number;
  trailFloor: number;
  gradRideRqSol: number;
  graceSlots: number;
  pacerTarget: number;
  pacerStartSec: number;
  pacerLamports: bigint;
  pacerMaxHold: number;
  ddHalf: number;
  ddStop: number;
}

export const CLEAN_DEFAULTS: CleanPumpParams = {
  upRqLo: 30.0,
  upRqHi: 45.0,
  upNet300Min: 15.0,
  upNet30Lo: -5.0,
  upNet30Hi: 1.5,
  upSlipBps: 300,
  upSizeSol: 0.45,
  upTp: 0.60,
  upSl: 0.10,
  upMaxHold: 240,

  flushRqLo: 45.0,
  flushRqHi: 68.0,
  flushNet30Max: -5.0,
  flushNet300Min: 10.0,
  flushSlipBps: 0,
  flushSizeSol: 0.35,
  flushTp: 0.24,
  flushSl: 0.10,
  flushMaxHold: 85,

  maxCreatorRatio: 0.65,
  maxTop10Ratio: 0.98,
  minHoldersCheck: 10,
  trailArm: 0.42,
  trailFloor: 0.22,

  gradRideRqSol: 70.0,
  graceSlots: 20,

  pacerTarget: 23,
  pacerStartSec: 9000,
  pacerLamports: 12_500_000n,
  pacerMaxHold: 15,

  ddHalf: 0.12,
  ddStop: 0.25,
};

const QUALIFYING_BUY = 10_000_000n;
const MIN_BUY_QUOTE = 11_000_000n;
const MAX_TICKS = 360;

function estimateNetSell(tokens: bigint, vq: bigint, vt: bigint, feeBps: bigint): bigint {
  if (tokens <= 0n || vt + tokens <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * feeBps + BPS - 1n) / BPS;
  return gross > fee ? gross - fee : 0n;
}

function solLamports(sol: number): bigint {
  return BigInt(Math.max(0, Math.floor(sol * 1_000_000_000)));
}

function computeConcentration(book: CoinBook): { holders: number; top10: number; creator: number } {
  const pos: bigint[] = [];
  let sum = 0n;
  for (const b of book.balances.values()) {
    if (b > 0n) {
      pos.push(b);
      sum += b;
    }
  }
  if (sum <= 0n) return { holders: 0, top10: 0, creator: 0 };
  pos.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  let top = 0n;
  const n = pos.length < 10 ? pos.length : 10;
  for (let i = 0; i < n; i++) top += pos[i]!;
  const cr = book.creator !== null ? (book.balances.get(book.creator) ?? 0n) : 0n;
  const denom = Number(sum);
  return {
    holders: pos.length,
    top10: Number(top) / denom,
    creator: cr > 0n ? Number(cr) / denom : 0,
  };
}

export function createCleanPumpStrategy(overrides: Partial<CleanPumpParams> = {}): Bot {
  const cfg: CleanPumpParams = { ...CLEAN_DEFAULTS, ...overrides };
  const books = new Map<Pubkey, CoinBook>();
  const qualified = new Set<Pubkey>();

  let peakEq = 10n * LAMPORTS_PER_SOL;
  let firstSlot = -1;
  let firstTs: number | null = null;
  let latestTs: number | null = null;

  function getBook(mint: Pubkey): CoinBook {
    let bk = books.get(mint);
    if (bk === undefined) {
      bk = {
        seenCreate: false,
        creator: null,
        balances: new Map<Pubkey, bigint>(),
        ticks: [],
        entrySlot: -1,
        peakPnl: 0,
        mode: 'none',
        pendingMode: 'none',
        entries: 0,
        pacerDone: false,
        costLamports: 0n,
        feeBps: 125n,
      };
      books.set(mint, bk);
    }
    return bk;
  }

  function handleFill(state: BotState, fill: Fill): void {
    const bk = books.get(fill.mint);
    if (bk === undefined) return;
    if (fill.side === 'buy') {
      if (fill.status === 'filled') {
        bk.costLamports += BigInt(fill.quote_lamports);
        if (bk.entrySlot < 0) {
          bk.entrySlot = fill.slot;
          bk.mode = bk.pendingMode !== 'none' ? bk.pendingMode : 'uptrend_pause';
          if (bk.mode === 'pacer') bk.pacerDone = true;
          else bk.entries += 1;
        }
        bk.pendingMode = 'none';
      } else if (!state.positions.has(fill.mint)) {
        bk.pendingMode = 'none';
      }
      return;
    }
    if (fill.side === 'sell' && fill.status === 'filled' && !state.positions.has(fill.mint)) {
      if (bk.costLamports >= QUALIFYING_BUY) qualified.add(fill.mint);
      bk.entrySlot = -1;
      bk.peakPnl = 0;
      bk.mode = 'none';
      bk.pendingMode = 'none';
      bk.costLamports = 0n;
    }
  }

  function onTrade(ev: TradeEventRecord): void {
    const bk = getBook(ev.mint);
    if (bk.creator === null && ev.creator) bk.creator = ev.creator;
    const prev = bk.balances.get(ev.user) ?? 0n;
    const delta = BigInt(ev.token_amount);
    bk.balances.set(ev.user, ev.is_buy ? prev + delta : prev - delta);

    const vq = Number(ev.virtual_quote_reserves) / 1e9;
    const vt = Number(ev.virtual_token_reserves) / 1e6;
    const rqSol = Number(ev.real_quote_reserves) / 1e9;
    const quoteSol = Number(ev.quote_amount) / 1e9;
    const price = vt > 0 ? vq / vt : 0;

    const pBps = BigInt(ev.fee_basis_points);
    const cBps = BigInt(ev.creator_fee_basis_points);
    if (pBps > 0n) bk.feeBps = pBps + cBps;

    bk.ticks.push({ slot: ev.slot, price, rqSol, isBuy: ev.is_buy, quoteSol });
    if (bk.ticks.length > MAX_TICKS) {
      bk.ticks.splice(0, bk.ticks.length - MAX_TICKS);
    }
  }

  function elapsedSeconds(slot: number): number {
    if (firstTs !== null && latestTs !== null && latestTs >= firstTs) {
      return latestTs - firstTs;
    }
    return firstSlot >= 0 ? Math.floor((slot - firstSlot) * 0.4) : 0;
  }

  return {
    onHello(state: BotState): void {
      peakEq = BigInt(state.hello.capital.lamports);
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;

      for (const f of batch.fills) handleFill(state, f);

      const touched = new Set<Pubkey>();
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (firstTs === null) firstTs = ev.block_time;
          latestTs = ev.block_time;
        }
        if (ev.event === 'CreateEvent') {
          const bk = getBook(ev.mint);
          bk.seenCreate = true;
          bk.creator = ev.creator;
        } else if (ev.event === 'TradeEvent') {
          onTrade(ev);
          touched.add(ev.mint);
        } else {
          const bk = books.get(ev.mint);
          if (bk !== undefined) {
            if (bk.costLamports >= QUALIFYING_BUY) qualified.add(ev.mint);
            bk.entrySlot = -1;
            bk.mode = 'none';
            bk.pendingMode = 'none';
            bk.costLamports = 0n;
          }
        }
      }

      let equity = state.cash;
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const bk = books.get(mint);
        equity += estimateNetSell(
          pos.token_amount,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          bk !== undefined ? bk.feeBps : 125n,
        );
      }
      if (equity > peakEq) peakEq = equity;
      const dd = peakEq > 0n ? Number(peakEq - equity) / Number(peakEq) : 0;
      const mult = dd >= cfg.ddStop ? 0 : dd >= cfg.ddHalf ? 0.55 : 1.0;

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const pending = new Set<Pubkey>();
      for (const p of state.pending.values()) pending.add(p.order.mint);

      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (pending.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const bk = books.get(mint);
        if (bk === undefined) continue;

        const held = bk.entrySlot >= 0 ? slot - bk.entrySlot : 0;
        const val = estimateNetSell(
          pos.token_amount,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          bk.feeBps,
        );
        const cost = pos.cost_lamports > 0n ? pos.cost_lamports : 1n;
        const pnl = Number(val - cost) / Number(cost);
        if (pnl > bk.peakPnl) bk.peakPnl = pnl;
        const rq = Number(curve.real_quote_reserves) / 1e9;

        if (bk.mode === 'pacer') {
          if (pnl >= 0.06) {
            orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 0 });
            pending.add(mint);
          } else if (pnl <= -0.08 || held >= cfg.pacerMaxHold) {
            orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3000 });
            pending.add(mint);
          }
          continue;
        }

        const isFlush = bk.mode === 'whale_flush';
        const tp = isFlush ? cfg.flushTp : cfg.upTp;
        const sl = isFlush ? cfg.flushSl : cfg.upSl;
        const maxHold = isFlush ? cfg.flushMaxHold : cfg.upMaxHold;
        const grad = rq >= cfg.gradRideRqSol;

        if (pnl <= -sl) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3000 });
          pending.add(mint);
          continue;
        }
        if (!grad && pnl >= tp) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 0 });
          pending.add(mint);
          continue;
        }
        if (!grad && !isFlush && bk.peakPnl >= cfg.trailArm && pnl <= cfg.trailFloor) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 200 });
          pending.add(mint);
          continue;
        }
        if (!grad && held >= maxHold) {
          const slip = pnl > 0 && held < maxHold + cfg.graceSlots ? 0 : 2500;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: slip });
          pending.add(mint);
          continue;
        }
      }

      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let freeCash = state.freeCashLamports();
      if (openSlots <= 0 || freeCash < MIN_BUY_QUOTE + txFee * 2n) return orders;

      const elapsed = elapsedSeconds(slot);
      const pacerOn = elapsed >= cfg.pacerStartSec && qualified.size < cfg.pacerTarget && openSlots >= 2;

      for (const mint of touched) {
        if (openSlots <= 0 || orders.length >= maxOrders) break;
        if (state.positions.has(mint) || pending.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const bk = books.get(mint);
        if (bk === undefined || bk.ticks.length < 4) continue;

        const last = bk.ticks[bk.ticks.length - 1]!;
        const rq = last.rqSol;

        let net30 = 0;
        let net300 = 0;
        for (let i = bk.ticks.length - 1; i >= 0; i--) {
          const t = bk.ticks[i]!;
          const dt = slot - t.slot;
          if (dt <= 30) net30 += t.isBuy ? t.quoteSol : -t.quoteSol;
          if (dt <= 300) net300 += t.isBuy ? t.quoteSol : -t.quoteSol;
          if (dt > 300) break;
        }

        let mode: Mode = 'none';
        let target = 0n;
        let slip = 300;

        if (mult > 0 && bk.entries < 1) {
          const upHit =
            rq >= cfg.upRqLo &&
            rq <= cfg.upRqHi &&
            net300 >= cfg.upNet300Min &&
            net30 >= cfg.upNet30Lo &&
            net30 <= cfg.upNet30Hi &&
            last.isBuy;
          const flushHit =
            !upHit &&
            rq >= cfg.flushRqLo &&
            rq <= cfg.flushRqHi &&
            net30 <= cfg.flushNet30Max &&
            net300 >= cfg.flushNet300Min;

          if (upHit || flushHit) {
            const conc = computeConcentration(bk);
            const ok =
              !bk.seenCreate ||
              conc.holders < cfg.minHoldersCheck ||
              (conc.creator <= cfg.maxCreatorRatio && conc.top10 <= cfg.maxTop10Ratio);
            if (ok) {
              if (upHit) {
                mode = 'uptrend_pause';
                target = solLamports(cfg.upSizeSol * mult);
                slip = cfg.upSlipBps;
              } else {
                mode = 'whale_flush';
                target = solLamports(cfg.flushSizeSol * mult);
                slip = cfg.flushSlipBps;
              }
            }
          }
        }

        if (
          mode === 'none' &&
          pacerOn &&
          !qualified.has(mint) &&
          !bk.pacerDone &&
          rq >= 2.0 &&
          rq <= 28.0 &&
          last.isBuy
        ) {
          mode = 'pacer';
          target = cfg.pacerLamports;
          slip = 300;
        }

        if (mode === 'none') continue;
        const cap = (state.maxBuyLamports(mint) * 98n) / 100n;
        let spend = cap < target ? cap : target;
        const bound = freeCash - txFee * 2n;
        if (spend > bound) spend = bound;
        if (spend < MIN_BUY_QUOTE) continue;

        bk.pendingMode = mode;
        orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: slip });
        pending.add(mint);
        openSlots -= 1;
        freeCash -= spend + txFee;
      }

      return orders;
    },
  };
}
