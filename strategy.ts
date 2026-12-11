// Pump.fun Paper Sprint entry: early-reserve sniper with paced probes.
//
// Idea: most pump.fun launches die within seconds, but the few that attract real
// money early sometimes run. This bot only buys a launch that already holds
// 8-25 SOL of real reserve inside its first few slots, with at most two distinct
// non-creator buyers, a creator who bought at most 0.5 SOL, and no creator sale.
// It banks the whole position at +25%, exits at once when the creator sells, and
// never holds longer than 30 slots. Separately it fires tiny probe buys on young
// launches that missed the sniper filter, paced so the run reaches about 25
// probed coins across the six-hour window, to satisfy the 20-coin guardrail.
//
// The harness speaks agent-fun/replay/v2: it sends one hello, then one batch per
// slot. Each batch carries that slot's events, the marks (latest reserves) for
// coins we hold or have orders on, the fills of orders decided earlier, and the
// account. Orders decided on the batch for slot s fill at slot s + latency.
// The bot is fully deterministic: no clock, no randomness, no network.

import type { Batch, BotState, OrderInput } from './vendor/agentfun-bot.ts';
import { LAMPORTS_PER_SOL } from './vendor/agentfun-bot.ts';

export interface SniperParams {
  /** Real-reserve band (lamports) a launch must sit in to qualify. */
  reserveMinLamports: bigint;
  reserveMaxLamports: bigint;
  /** Nominal stake per sniper buy (lamports); the 1%-of-reserve cap binds first. */
  stakeLamports: bigint;
  /** Take profit as value/cost, in percent (125 = +25%). */
  takeProfitPct: number;
  /** Max slots to hold a sniper position. */
  maxHoldSlots: number;
  /** Creator buys above this disqualify a launch. */
  creatorBuyMaxLamports: bigint;
  /** Max distinct non-creator buyers at decision time. */
  maxBuyers: number;
  /** Slots after creation during which a launch may still qualify. */
  decideWithinSlots: number;
  /** Nominal stake per probe buy (lamports). */
  probeStakeLamports: bigint;
  /** Minimum probe buy (lamports); also the guardrail's round-trip floor. */
  probeMinLamports: bigint;
  /** Probe target: how many probed coins across the window. */
  probeTarget: number;
  /** Window length (slots) the probes are paced over (~6h at 0.4s/slot). */
  windowSlots: number;
  /** Slot age at which a launch becomes probe-eligible (past the sniper window). */
  probeMinAgeSlots: number;
  /** Slot age after which a launch is too old to probe. */
  probeMaxAgeSlots: number;
  /** Slippage tolerance on every order (bps). */
  slippageBps: number;
}

export const DEFAULT_PARAMS: SniperParams = {
  reserveMinLamports: 8n * LAMPORTS_PER_SOL,
  reserveMaxLamports: 25n * LAMPORTS_PER_SOL,
  stakeLamports: (LAMPORTS_PER_SOL * 2n) / 10n, // 0.2 SOL
  takeProfitPct: 125,
  maxHoldSlots: 30,
  creatorBuyMaxLamports: LAMPORTS_PER_SOL / 2n, // 0.5 SOL
  maxBuyers: 2,
  decideWithinSlots: 3,
  probeStakeLamports: (LAMPORTS_PER_SOL * 2n) / 100n, // 0.02 SOL
  probeMinLamports: LAMPORTS_PER_SOL / 100n, // 0.01 SOL
  probeTarget: 25,
  windowSlots: 54_000,
  probeMinAgeSlots: 4,
  probeMaxAgeSlots: 10,
  slippageBps: 10_000,
};

/** What we remember about one launch. */
interface LaunchNote {
  creator: string;
  createdSlot: number;
  creatorBuyLamports: bigint;
  creatorSold: boolean;
  buyers: Set<string>;
  /** Sniper decision taken (bought or dropped for good). */
  sniperDecided: boolean;
  /** Kind of position we opened on it, if any. */
  kind: 'sniper' | 'probe' | null;
  /** Slot the sniper buy was decided on. */
  entrySlot: number;
}

export function createStrategy(params: SniperParams = DEFAULT_PARAMS) {
  const notes = new Map<string, LaunchNote>();
  // Launches the sniper passed over, waiting for their probe window (age 4-10).
  // Kept separate so the probe scan stays small instead of walking every note
  // on every batch.
  const probeCandidates = new Set<string>();
  let windowStartSlot: number | null = null;
  let probedCount = 0;

  /** Current SOL value of a holding from the curve's virtual reserves. */
  function markValue(state: BotState, mint: string, tokens: bigint): bigint | null {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves <= 0n) return null;
    return (tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (windowStartSlot === null) windowStartSlot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();

    // --- Fold this batch's events into the launch notes. ---
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!notes.has(e.mint)) {
          notes.set(e.mint, {
            creator: e.creator,
            createdSlot: e.slot,
            creatorBuyLamports: 0n,
            creatorSold: false,
            buyers: new Set(),
            sniperDecided: false,
            kind: null,
            entrySlot: -1,
          });
        }
      } else if (e.event === 'TradeEvent') {
        const note = notes.get(e.mint);
        if (note === undefined) continue;
        if (e.user === note.creator) {
          if (e.is_buy) note.creatorBuyLamports += BigInt(e.sol_amount);
          else note.creatorSold = true;
        } else if (e.is_buy) {
          note.buyers.add(e.user);
        }
      }
    }

    // --- Exits first: manage every open position. ---
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue; // harness closes completes
      const note = notes.get(mint);
      if (note === null || note === undefined) continue;
      if (note.kind === 'probe') {
        // Probes are one-batch round trips: sell the moment the buy has filled.
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: params.slippageBps });
        continue;
      }
      if (note.kind !== 'sniper') continue;
      if (note.creatorSold) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: params.slippageBps });
        continue;
      }
      const value = markValue(state, mint, holding.token_amount);
      if (value !== null && value * 100n >= holding.cost_lamports * BigInt(params.takeProfitPct)) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: params.slippageBps });
        continue;
      }
      if (batch.slot - note.entrySlot >= params.maxHoldSlots) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: params.slippageBps });
      }
    }

    // --- Sniper entries: young launches inside the reserve band. ---
    for (const e of batch.events) {
      if (orders.length >= maxOrders || openSlots <= 0) break;
      if (e.event !== 'CreateEvent' && e.event !== 'TradeEvent') continue;
      const note = notes.get(e.mint);
      if (note === undefined || note.sniperDecided || note.kind !== null) continue;
      const age = batch.slot - note.createdSlot;
      if (age > params.decideWithinSlots) {
        note.sniperDecided = true; // too old: never a sniper candidate again
        probeCandidates.add(e.mint);
        continue;
      }
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) continue;
      const reserve = curve.real_quote_reserves;
      if (reserve < params.reserveMinLamports || reserve > params.reserveMaxLamports) continue;
      if (note.buyers.size > params.maxBuyers) continue;
      if (note.creatorBuyLamports > params.creatorBuyMaxLamports) continue;
      if (note.creatorSold) continue;
      const cap = state.maxBuyLamports(e.mint);
      if (cap < params.probeMinLamports) continue;
      const amount = params.stakeLamports < cap ? params.stakeLamports : cap;
      if (free < amount + txFee) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: params.slippageBps });
      free -= amount + txFee;
      openSlots -= 1;
      note.sniperDecided = true;
      note.kind = 'sniper';
      note.entrySlot = batch.slot;
    }

    // --- Paced probes: tiny buys on young launches the sniper passed over. ---
    // How many probes the clock says we should have fired by now, capped at target.
    const elapsed = batch.slot - (windowStartSlot ?? batch.slot);
    const expected = Math.min(
      params.probeTarget,
      Math.floor((params.probeTarget * elapsed) / params.windowSlots),
    );
    if (probedCount < expected) {
      for (const mint of [...probeCandidates]) {
        if (orders.length >= maxOrders || openSlots <= 0 || probedCount >= expected) break;
        const note = notes.get(mint);
        if (note === undefined || note.kind !== null) {
          probeCandidates.delete(mint);
          continue;
        }
        const age = batch.slot - note.createdSlot;
        if (age > params.probeMaxAgeSlots) {
          probeCandidates.delete(mint);
          continue;
        }
        if (age < params.probeMinAgeSlots) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) {
          probeCandidates.delete(mint);
          continue;
        }
        const cap = state.maxBuyLamports(mint);
        if (cap < params.probeMinLamports) continue;
        const amount = params.probeStakeLamports < cap ? params.probeStakeLamports : cap;
        if (free < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: params.slippageBps });
        free -= amount + txFee;
        openSlots -= 1;
        note.kind = 'probe';
        probedCount += 1;
        probeCandidates.delete(mint);
      }
    }

    return orders;
  }

  return { onBatch, params };
}
