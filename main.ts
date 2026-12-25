// Lean Momentum, Quick Exit — deterministic pump.fun paper bot (agent-fun/replay/v2).
// Design goal after earlier wall-budget timeouts: O(1) work per event, a small
// capped watchlist, no sorting of the whole universe, at most 4 orders per batch.
// Buys are small and fixed-size, only into curves that already hold real SOL
// reserves and show repeated buy pressure; exits are fast (take-profit,
// stop-loss, or age). No clock, no randomness, no network: byte-identical logs.
import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";

const BUY_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL per entry
const MIN_REAL_RESERVES = 3n * LAMPORTS_PER_SOL; // curve must already hold 3 SOL
const MAX_WATCH = 400; // hard cap on tracked mints (memory + speed)
const MAX_ORDERS = 4; // per batch, well under the harness cap
const TAKE_PROFIT_BPS = 3500n; // +35% marked value vs cost
const STOP_LOSS_BPS = 2500n; // -25% marked value vs cost
const MAX_HOLD_SLOTS = 900; // ~6 minutes of slots, then leave

interface Watch {
  buys: number;
  sells: number;
  lastSlot: number;
  boughtSlot: number; // -1 when not held by us
}

const watch = new Map<string, Watch>();

function prune(slot: number): void {
  if (watch.size <= MAX_WATCH) return;
  for (const [mint, w] of watch) {
    if (watch.size <= MAX_WATCH) break;
    if (w.boughtSlot < 0 && slot - w.lastSlot > 200) watch.delete(mint);
  }
}

await runBot({
  onBatch(state, batch) {
    const orders = [];

    // 1) Fold this batch's events into the capped watchlist (O(events)).
    for (const e of batch.events) {
      if (e.event !== "TradeEvent") continue;
      let w = watch.get(e.mint);
      if (!w) {
        if (watch.size >= MAX_WATCH * 2) continue;
        w = { buys: 0, sells: 0, lastSlot: batch.slot, boughtSlot: -1 };
        watch.set(e.mint, w);
      }
      if (e.is_buy) w.buys++;
      else w.sells++;
      w.lastSlot = batch.slot;
    }
    prune(batch.slot);

    // 2) Exits first: mark each held position against its curve reserves.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= MAX_ORDERS) break;
      const curve = state.curves.get(mint);
      const w = watch.get(mint);
      if (!curve || curve.complete || curve.virtual_token_reserves === 0n) continue;
      const marked =
        (holding.token_amount * curve.virtual_quote_reserves) /
        curve.virtual_token_reserves;
      const cost = holding.cost_lamports;
      const aged = w !== undefined && w.boughtSlot >= 0 &&
        batch.slot - w.boughtSlot > MAX_HOLD_SLOTS;
      const takeProfit = marked * 10000n >= cost * (10000n + TAKE_PROFIT_BPS);
      const stopLoss = marked * 10000n <= cost * (10000n - STOP_LOSS_BPS);
      if (takeProfit || stopLoss || aged) {
        orders.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 1500,
        });
        if (w) w.boughtSlot = -1;
      }
    }

    // 3) Entries: repeated buy pressure on a curve with real reserves,
    //    respecting position cap, free cash, and the per-mint size cap.
    const committed = state.committedPositionCount();
    const room = state.hello.caps.max_open_positions - committed;
    if (room > 0 && state.freeCashLamports() > BUY_LAMPORTS * 2n) {
      let opened = 0;
      for (const [mint, w] of watch) {
        if (orders.length >= MAX_ORDERS || opened >= room) break;
        if (w.boughtSlot >= 0 || state.positions.has(mint)) continue;
        if (w.buys < 6 || w.buys < w.sells * 2) continue;
        if (batch.slot - w.lastSlot > 30) continue; // pressure must be fresh
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (curve.real_quote_reserves < MIN_REAL_RESERVES) continue;
        if (state.maxBuyLamports(mint) < BUY_LAMPORTS) continue;
        orders.push({
          side: "buy",
          mint,
          quote_lamports: BUY_LAMPORTS,
          max_slippage_bps: 800,
        });
        w.boughtSlot = batch.slot;
        opened++;
      }
    }

    return orders;
  },
});

// Revision note: caps and exits above stay deliberately lean for the wall budget.
