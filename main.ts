// Pump.fun 6h paper sprint bot — original dip-buy flow strategy, written for this entry.
//
// Idea in one paragraph: chasing green momentum on pump.fun curves mostly buys
// other people's exits (local tuning confirmed it: every momentum variant lost).
// What worked instead is buying a sharp dip on a curve that already proved real
// demand — a large real SOL reserve means many buyers already committed — while
// distinct buyers are still stepping in during the dip rather than fleeing.
// So: real reserve in a mature-but-not-migrating band, price down 12-45% over
// the last ~80 seconds, buy volume still a large share of flow, several distinct
// buyers, then a mechanical exit (take-profit, hard stop, trailing stop off the
// peak mark, max-hold clock, stale-flow exit) because the bounce, when it comes,
// is quick. Stake is whatever the 1%-of-real-reserve cap allows. One round trip
// per mint, ever — rotation across coins, which also satisfies the >=20
// distinct-mint guardrail naturally over a 6h window.
// Everything is derived from batch slots/events: no clock, no randomness, no env.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

// ---- tunable parameters -----------------------------------------------------
const TARGET_STAKE_SOL = 1.00; // desired stake; the reserve cap may shrink it
const MIN_STAKE_SOL = 0.25; // below this the round trip is not worth the fees
const MIN_REAL_RESERVE_SOL = 26; // cap = 1% of real reserve, so this floors stake
const MAX_REAL_RESERVE_SOL = 78; // later than this the easy part of the move is gone
const FLOW_WINDOW_SLOTS = 200; // ~80s of flow we judge momentum on
// Entry flow gates are deliberately set a notch looser than the dev-window
// optimum (buy share 0.45 / 6 buyers / 1.5 SOL). The final window is a
// different 6h slice: at the tighter gates dev produced only 27 round-trip
// coins against a >=20 guardrail, so a quieter final window could fail the
// guardrail outright and forfeit any prize regardless of PnL. Loosening the
// flow gates (while keeping the reserve band and dip band untouched, since
// those carry the edge) lifts dev to 31 coins for a small PnL give-back —
// trading a little expected PnL for a much safer guardrail margin.
const MIN_BUY_VOLUME_SOL = 1.2; // buy flow inside the window
const MIN_BUY_SHARE = 0.36; // buyVol / (buyVol + sellVol)
const MIN_DISTINCT_BUYERS = 5; // distinct buyer wallets inside the window
const MIN_WINDOW_GAIN = -0.45; // dip-buy test: price fell in the window
const MAX_WINDOW_GAIN = -0.12; // ...but not a total collapse
const MAX_GAIN_FROM_FIRST = 8.0; // price vs first price we ever saw for the mint
const MIN_TRADES_SEEN = 30;
const MAX_AGE_SLOTS = 30000; // ignore ancient curves that suddenly twitch
const TAKE_PROFIT = 0.22;
const STOP_LOSS = -0.10;
const TRAIL_ARM = 0.10; // trailing stop arms once peak pnl reaches this
const TRAIL_GIVEBACK = 0.07; // exit if pnl falls this far below the peak
const MAX_HOLD_SLOTS = 900; // ~6 minutes, then rotate regardless
const STALE_SLOTS = 300; // no trades on our coin for this long -> exit
const BUY_SLIPPAGE_BPS = 2200;
const SELL_SLIPPAGE_BPS = 10000; // exits must fill; a rejected sell is worse
const MIN_CASH_KEEP_SOL = 0.05;
// -----------------------------------------------------------------------------

interface FlowTick {
  slot: number;
  price: number;
  buySol: number;
  sellSol: number;
  buyer: string | null;
}

interface MintTrack {
  firstPrice: number;
  ticks: FlowTick[];
  lastTradeSlot: number;
}

interface PositionMeta {
  entrySlot: number;
  peakPnl: number;
}

const tracks = new Map<string, MintTrack>();
const everBought = new Set<string>();
const positionMeta = new Map<string, PositionMeta>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function solOf(lamports: bigint): number {
  return Number(lamports) / Number(LAMPORTS_PER_SOL);
}

await runBot({
  onBatch(state, batch) {
    const orders: any[] = [];
    const slot = batch.slot;

    // 1) Fold this batch's trades into per-mint flow tracks.
    const tradedNow = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (!(price > 0)) continue;
      let track = tracks.get(e.mint);
      if (!track) {
        track = { firstPrice: price, ticks: [], lastTradeSlot: slot };
        tracks.set(e.mint, track);
      }
      const sol = Number(BigInt(e.quote_amount)) / Number(LAMPORTS_PER_SOL);
      track.ticks.push({
        slot,
        price,
        buySol: e.is_buy ? sol : 0,
        sellSol: e.is_buy ? 0 : sol,
        buyer: e.is_buy ? e.user : null,
      });
      track.lastTradeSlot = slot;
      tradedNow.add(e.mint);
      // Prune ticks outside the flow window so memory stays flat over 6h.
      while (track.ticks.length > 0 && track.ticks[0].slot < slot - FLOW_WINDOW_SLOTS) {
        track.ticks.shift();
      }
    }

    // Remember when each held position actually filled, for the hold clock.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && !positionMeta.has(f.mint)) {
        positionMeta.set(f.mint, { entrySlot: f.slot, peakPnl: 0 });
      }
      if (f.side === 'sell' && f.status === 'filled') positionMeta.delete(f.mint);
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // 2) Exits first: a freed slot can be reused by an entry in the same batch.
    let exitsSent = 0;
    for (const [mint, holding] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (!(price > 0)) continue;
      // Mark value net of an approximate sell fee; own price impact is small
      // because the stake is capped at 1% of the real reserve.
      const markLamports = Number(holding.token_amount) * price * 0.9875;
      const pnl = markLamports / Number(holding.cost_lamports) - 1;
      let meta = positionMeta.get(mint);
      if (!meta) {
        meta = { entrySlot: slot, peakPnl: pnl };
        positionMeta.set(mint, meta);
      }
      if (pnl > meta.peakPnl) meta.peakPnl = pnl;
      const track = tracks.get(mint);
      const stale = track ? slot - track.lastTradeSlot >= STALE_SLOTS : false;
      const heldTooLong = slot - meta.entrySlot >= MAX_HOLD_SLOTS;
      const trailingOut = meta.peakPnl >= TRAIL_ARM && pnl <= meta.peakPnl - TRAIL_GIVEBACK;
      if (pnl >= TAKE_PROFIT || pnl <= STOP_LOSS || trailingOut || heldTooLong || stale) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
        exitsSent++;
      }
    }

    // 3) Entries: only coins that traded in this very batch can qualify, so we
    //    never act on a stale mark. Rank qualifiers by buy flow, take the best.
    const openAfterExits = state.committedPositionCount() - exitsSent;
    const slotsFree = state.hello.caps.max_open_positions - openAfterExits;
    if (slotsFree > 0) {
      interface Candidate {
        mint: string;
        stakeLamports: bigint;
        score: number;
      }
      const candidates: Candidate[] = [];
      for (const mint of tradedNow) {
        if (everBought.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        const track = tracks.get(mint);
        if (!curve || !track || curve.complete) continue;
        if (track.ticks.length === 0) continue; // defensive: no flow, no entry
        if (curve.trades < MIN_TRADES_SEEN) continue;
        if (curve.created_slot !== null && slot - curve.created_slot > MAX_AGE_SLOTS) continue;
        const realReserve = solOf(curve.real_quote_reserves);
        if (realReserve < MIN_REAL_RESERVE_SOL || realReserve > MAX_REAL_RESERVE_SOL) continue;

        let buyVol = 0;
        let sellVol = 0;
        const buyers = new Set<string>();
        for (const t of track.ticks) {
          buyVol += t.buySol;
          sellVol += t.sellSol;
          if (t.buyer) buyers.add(t.buyer);
        }
        if (buyVol < MIN_BUY_VOLUME_SOL) continue;
        if (buyers.size < MIN_DISTINCT_BUYERS) continue;
        const buyShare = buyVol / (buyVol + sellVol);
        if (buyShare < MIN_BUY_SHARE) continue;

        const priceNow = track.ticks[track.ticks.length - 1].price;
        const priceWindowStart = track.ticks[0].price;
        const windowGain = priceNow / priceWindowStart - 1;
        if (windowGain < MIN_WINDOW_GAIN || windowGain > MAX_WINDOW_GAIN) continue;
        if (priceNow / track.firstPrice > MAX_GAIN_FROM_FIRST) continue;

        const capLamports = state.maxBuyLamports(mint);
        const targetLamports = BigInt(Math.floor(TARGET_STAKE_SOL * Number(LAMPORTS_PER_SOL)));
        const stake = capLamports < targetLamports ? (capLamports * 98n) / 100n : targetLamports;
        if (solOf(stake) < MIN_STAKE_SOL) continue;

        // Prefer strong, broad, still-early flow.
        const score = buyVol * buyShare * Math.min(buyers.size, 12) / (1 + Math.max(windowGain, 0));
        candidates.push({ mint, stakeLamports: stake, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let freeCash = state.freeCashLamports();
      const keepLamports = BigInt(Math.floor(MIN_CASH_KEEP_SOL * Number(LAMPORTS_PER_SOL)));
      let taken = 0;
      for (const c of candidates) {
        if (taken >= slotsFree || orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (freeCash - c.stakeLamports < keepLamports) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: c.stakeLamports,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        everBought.add(c.mint);
        freeCash -= c.stakeLamports + state.txFeeLamports();
        taken++;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
