import {
  runBot,
  type Batch,
  type BotState,
  type Done,
  type Fill,
  type Order,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const MAX_STAKE_LAMPORTS = 350_000_000n;
const MIN_STAKE_LAMPORTS = 50_000_000n;
const PROBE_STAKE_LAMPORTS = 12_000_000n;
const MIN_ROUND_TRIP_LAMPORTS = 10_000_000n;
const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 10_000;
const MIN_AGE_SLOTS = 60;
const MAX_AGE_SLOTS = 3000;
const MAX_TRADE_GAP_SLOTS = 25;
const STALE_SLOTS = 400;
const TIME_STOP_SLOTS = 900;
const PROBE_MIN_RESERVE_SOL = 15;
const PROBE_COOLDOWN_SLOTS = 3000;
const CLEANUP_INTERVAL_BATCHES = 256;
const CLEANUP_AGE_SLOTS = 20_000;
const TAKE_PROFIT = 1.25;
const TRAILING_PEAK = 1.12;
const TRAILING_DRAWDOWN = 0.92;
const STOP_LOSS = 0.90;
const RESERVE_COLLAPSE = 0.80;
const GRADUATION_RESERVE_SOL = 72;
const MAX_BUYS_PER_BATCH = 1;

interface MintStats {
  mint: Pubkey; createdSlot: number | null; firstSeenSlot: number; tradeCount: number;
  buySol: bigint; sellSol: bigint; buyers: Set<string>; largestBuy: bigint;
  firstPrice: number; peakPrice: number; lastTradeSlot: number | null;
  realReserveSol: number; firstRealReserveSol: number; complete: boolean;
}

interface OpenTrade {
  mint: Pubkey; tokenAmount: bigint; costLamports: bigint; initialCostLamports: bigint;
  entryPrice: number; entryReserveSol: number; entrySlot: number; peakPrice: number;
  isProbe: boolean; buyTxLamports: bigint; realizedLamports: bigint; soldLamports: bigint;
}

interface PendingBuy {
  mint: Pubkey; clientId: string; decisionPrice: number; decisionReserveSol: number;
  decisionSlot: number; isProbe: boolean;
}

interface Candidate { mint: Pubkey; score: number; stakeLamports: bigint; }

interface SellPlan {
  mint: Pubkey; tokenAmount: bigint; priority: number; reason: string;
}

interface ForcedSell { reason: string; }

function price(quoteReserves: bigint, tokenReserves: bigint): number {
  if (tokenReserves <= 0n || quoteReserves < 0n) return 0;
  const quote = Number(quoteReserves);
  const token = Number(tokenReserves);
  if (!Number.isFinite(quote) || !Number.isFinite(token) || token <= 0) return 0;
  return quote / token;
}

function sol(lamports: bigint): number {
  return Number(lamports) / Number(SOL);
}

function hasPending(state: BotState, mint: Pubkey, side?: 'buy' | 'sell'): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.mint !== mint) continue;
    if (side === undefined || pending.order.side === side) return true;
  }
  return false;
}

class SecondWindBot {
  private readonly stats = new Map<Pubkey, MintStats>();
  private readonly openTrades = new Map<Pubkey, OpenTrade>();
  private readonly boughtMints = new Set<Pubkey>();
  private readonly qualifyingRoundTrips = new Set<Pubkey>();
  private readonly profitableRoundTrips = new Set<Pubkey>();
  private readonly pendingBuys = new Map<string, PendingBuy>();
  private readonly forcedSells = new Map<Pubkey, ForcedSell>();
  private firstBatchSlot: number | null = null;
  private lastProbeSlot: number | null = null;
  private batches = 0;
  private buyCount = 0;
  private sellCount = 0;
  private probeBuyCount = 0;
  private probeSellCount = 0;
  private realizedLamports = 0n;

  onHello(state: BotState): void {
    process.stderr.write(
      `SECOND WIND armed: capital=${sol(state.hello.capital.lamports).toFixed(4)} SOL ` +
        `max_positions=${state.hello.caps.max_open_positions} max_orders=${state.hello.caps.max_orders_per_batch}\n`,
    );
  }

  onBatch(state: BotState, batch: Batch): Order[] {
    this.batches += 1;
    if (this.firstBatchSlot === null) this.firstBatchSlot = batch.slot;
    this.processEvents(batch.events);
    this.applyFills(state, batch.fills);
    this.syncOpenTrades(state, batch.slot);
    if (this.batches % CLEANUP_INTERVAL_BATCHES === 0) this.cleanup(state, batch.slot);

    const orders: Order[] = [];
    const sellPlans = this.buildSellPlans(state, batch.slot);
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const exitPlans = [...sellPlans.values()].sort((a, b) => a.priority - b.priority).slice(0, maxOrders);
    for (const plan of exitPlans) {
      const clientId = plan.reason === 'probe' ? `probeout${this.probeSellCount}` : state.clientId();
      orders.push({ side: 'sell', client_id: clientId, mint: plan.mint,
        token_amount: plan.tokenAmount.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
      this.sellCount += 1;
    }

    const elapsed = batch.slot - (this.firstBatchSlot ?? batch.slot);
    const distinctBought = this.boughtMints.size;
    const relaxed = elapsed > 90_000 && distinctBought < 8;
    const probeAllowed =
      elapsed > 150_000 &&
      distinctBought < 14 &&
      !this.hasPendingProbe(state) &&
      (this.lastProbeSlot === null || batch.slot - this.lastProbeSlot >= PROBE_COOLDOWN_SLOTS);

    let reservedBuys = 0n;
    let reservedTxs = 0n;
    let buysSent = 0;
    const normalBudget = Math.min(MAX_BUYS_PER_BATCH, maxOrders - orders.length);
    if (normalBudget > 0) {
      const candidates = this.entryCandidates(state, batch, relaxed);
      candidates.sort((a, b) => b.score - a.score);
      for (const candidate of candidates) {
        if (buysSent >= normalBudget) break;
        if (state.committedPositionCount() + buysSent >= state.hello.caps.max_open_positions) break;
        const tx = state.txFeeLamports();
        const cost = candidate.stakeLamports + tx;
        if (reservedBuys + reservedTxs + cost > state.freeCashLamports()) continue;
        const pending: PendingBuy = {
          mint: candidate.mint,
          clientId: state.clientId(),
          decisionPrice: this.currentPrice(state, candidate.mint),
          decisionReserveSol: this.currentReserveSol(state, candidate.mint),
          decisionSlot: batch.slot,
          isProbe: false,
        };
        this.pendingBuys.set(pending.clientId, pending);
        orders.push({
          side: 'buy',
          client_id: pending.clientId,
          mint: candidate.mint,
          quote_lamports: candidate.stakeLamports.toString(),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        reservedBuys += candidate.stakeLamports;
        reservedTxs += tx;
        this.buyCount += 1;
        buysSent += 1;
      }
    }

    if (probeAllowed && buysSent < MAX_BUYS_PER_BATCH && orders.length < maxOrders) {
      const probe = this.findProbe(state, batch);
      if (probe !== null) {
        const tx = state.txFeeLamports();
        const cost = PROBE_STAKE_LAMPORTS + tx;
        if (reservedBuys + reservedTxs + cost <= state.freeCashLamports() && state.committedPositionCount() + buysSent + 1 <= state.hello.caps.max_open_positions) {
          const pending: PendingBuy = {
            mint: probe.mint,
            clientId: `probe${this.probeBuyCount + 1}`,
            decisionPrice: this.currentPrice(state, probe.mint),
            decisionReserveSol: this.currentReserveSol(state, probe.mint),
            decisionSlot: batch.slot,
            isProbe: true,
          };
          this.pendingBuys.set(pending.clientId, pending);
          this.lastProbeSlot = batch.slot;
          this.probeBuyCount += 1;
          process.stderr.write(`PROBE buy ${probe.mint} ${PROBE_STAKE_LAMPORTS} lamports slot ${batch.slot}\n`);
          orders.push({
            side: 'buy',
            client_id: pending.clientId,
            mint: probe.mint,
            quote_lamports: PROBE_STAKE_LAMPORTS.toString(),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          reservedBuys += PROBE_STAKE_LAMPORTS;
          reservedTxs += tx;
          buysSent += 1;
        }
      }
    }

    return orders;
  }

  onDone(state: BotState, done: Done): void {
    const openCost = [...this.openTrades.values()].reduce((sum, trade) => sum + trade.costLamports, 0n);
    process.stderr.write(
      `SECOND WIND done: batches=${this.batches} buys=${this.buyCount} sells=${this.sellCount} ` +
        `probes=${this.probeBuyCount}/${this.probeSellCount} bought=${this.boughtMints.size} ` +
        `round_trips=${this.qualifyingRoundTrips.size} profitable=${this.profitableRoundTrips.size} ` +
        `realized=${sol(this.realizedLamports).toFixed(6)} SOL open_cost=${sol(openCost).toFixed(6)} SOL ` +
        `reason=${done.reason}\n`,
    );
  }

  private processEvents(events: Batch['events']): void {
    for (const event of events) {
      if (event.event === 'TradeEvent') {
        const tradePrice = price(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        let stats = this.stats.get(event.mint);
        if (stats === undefined) {
          stats = this.createStats(event.mint, null, event.slot, tradePrice, tradePrice, event.slot);
          this.stats.set(event.mint, stats);
        }
        stats.tradeCount += 1;
        const solAmount = BigInt(event.sol_amount);
        if (event.is_buy) {
          stats.buySol += solAmount;
          stats.buyers.add(event.user);
          if (solAmount > stats.largestBuy) stats.largestBuy = solAmount;
        } else {
          stats.sellSol += solAmount;
        }
        if (stats.firstPrice === 0) stats.firstPrice = tradePrice;
        if (tradePrice > stats.peakPrice) stats.peakPrice = tradePrice;
        stats.lastTradeSlot = event.slot;
        const real = sol(BigInt(event.real_quote_reserves));
        if (real > 0 && stats.firstRealReserveSol <= 0) stats.firstRealReserveSol = real;
        stats.realReserveSol = real;
      } else if (event.event === 'CreateEvent') {
        const createPrice = price(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        let stats = this.stats.get(event.mint);
        if (stats === undefined) {
          stats = this.createStats(event.mint, event.slot, event.slot, createPrice, createPrice, null);
          this.stats.set(event.mint, stats);
        } else if (stats.createdSlot === null) {
          stats.createdSlot = event.slot;
        }
      } else {
        const stats = this.stats.get(event.mint);
        if (stats !== undefined) stats.complete = true;
      }
    }
  }

  private createStats(mint: Pubkey, createdSlot: number | null, firstSeenSlot: number,
    firstPriceValue: number, peakPriceValue: number, lastTradeSlot: number | null): MintStats {
    return {
      mint, createdSlot, firstSeenSlot, tradeCount: 0, buySol: 0n, sellSol: 0n,
      buyers: new Set<string>(), largestBuy: 0n, firstPrice: firstPriceValue,
      peakPrice: peakPriceValue, lastTradeSlot, realReserveSol: 0, firstRealReserveSol: 0,
      complete: false,
    };
  }

  private applyFills(state: BotState, fills: Fill[]): void {
    for (const fill of fills) {
      const pendingBuy = this.pendingBuys.get(fill.client_id);
      if (pendingBuy !== undefined) {
        this.pendingBuys.delete(fill.client_id);
        if (fill.status === 'filled') {
          const fillToken = BigInt(fill.token_amount);
          const fillQuote = BigInt(fill.quote_lamports);
          const position = state.positions.get(pendingBuy.mint);
          const token = position?.token_amount ?? fillToken;
          const quote = position?.cost_lamports ?? fillQuote;
          if (token > 0n && quote > 0n) {
            let entryPrice = pendingBuy.decisionPrice;
            if (fillToken > 0n && fillQuote > 0n) entryPrice = Number(fillQuote) / Number(fillToken);
            else if (token > 0n && quote > 0n) entryPrice = Number(quote) / Number(token);
            const entryReserve =
              pendingBuy.decisionReserveSol > 0 ? pendingBuy.decisionReserveSol : this.currentReserveSol(state, pendingBuy.mint);
            this.openTrades.set(pendingBuy.mint, {
              mint: pendingBuy.mint, tokenAmount: token, costLamports: quote, initialCostLamports: quote,
              entryPrice, entryReserveSol: entryReserve,
              entrySlot: fill.slot > 0 ? fill.slot : pendingBuy.decisionSlot,
              peakPrice: entryPrice, isProbe: pendingBuy.isProbe,
              buyTxLamports: BigInt(fill.tx_fee_lamports),
              realizedLamports: 0n, soldLamports: 0n,
            });
            this.boughtMints.add(pendingBuy.mint);
            if (pendingBuy.isProbe) {
              this.forcedSells.set(pendingBuy.mint, { reason: 'probe' });
            }
          }
        }
        continue;
      }
      if (fill.status !== 'filled') continue;
      const trade = this.openTrades.get(fill.mint);
      if (trade === undefined) continue;
      if (fill.client_id.startsWith('_')) {
        this.closeTrade(trade, BigInt(fill.quote_lamports), BigInt(fill.tx_fee_lamports));
        continue;
      }
      this.applySellFill(trade, fill);
    }
  }

  private applySellFill(trade: OpenTrade, fill: Fill): void {
    const sold = BigInt(fill.token_amount);
    const proceeds = BigInt(fill.quote_lamports) - BigInt(fill.tx_fee_lamports);
    if (sold >= trade.tokenAmount) {
      this.closeTrade(trade, proceeds, 0n);
      return;
    }
    if (sold <= 0n) return;
    const remaining = trade.tokenAmount - sold;
    const remainingCost = (trade.costLamports * remaining) / trade.tokenAmount;
    const soldCost = trade.costLamports - remainingCost;
    trade.realizedLamports += proceeds - soldCost;
    trade.soldLamports += BigInt(fill.quote_lamports);
    trade.tokenAmount = remaining;
    trade.costLamports = remainingCost;
  }

  private closeTrade(trade: OpenTrade, proceeds: bigint, sellTx: bigint): void {
    const net = trade.realizedLamports + proceeds - sellTx - trade.costLamports - trade.buyTxLamports;
    this.realizedLamports += net;
    const roundTripSize = trade.initialCostLamports + trade.soldLamports + proceeds + sellTx;
    if (roundTripSize >= MIN_ROUND_TRIP_LAMPORTS) this.qualifyingRoundTrips.add(trade.mint);
    if (net >= MIN_ROUND_TRIP_LAMPORTS) this.profitableRoundTrips.add(trade.mint);
    this.openTrades.delete(trade.mint);
    this.forcedSells.delete(trade.mint);
  }

  private syncOpenTrades(state: BotState, slot: number): void {
    for (const position of state.positions.values()) {
      if (this.openTrades.has(position.mint)) continue;
      const token = position.token_amount;
      if (token <= 0n) continue;
      const cost = position.cost_lamports;
      const entryPrice = Number(cost) / Number(token);
      this.openTrades.set(position.mint, {
        mint: position.mint, tokenAmount: token, costLamports: cost, initialCostLamports: cost,
        entryPrice, entryReserveSol: this.currentReserveSol(state, position.mint), entrySlot: slot,
        peakPrice: entryPrice, isProbe: false, buyTxLamports: 0n,
        realizedLamports: 0n, soldLamports: 0n,
      });
    }
    for (const mint of [...this.openTrades.keys()]) {
      if (state.positions.has(mint) || this.forcedSells.has(mint)) continue;
      if (hasPending(state, mint, 'sell')) continue;
      this.openTrades.delete(mint);
    }
  }

  private buildSellPlans(state: BotState, slot: number): Map<Pubkey, SellPlan> {
    const plans = new Map<Pubkey, SellPlan>();
    for (const trade of this.openTrades.values()) {
      const position = state.positions.get(trade.mint);
      if (position === undefined) continue;
      if (hasPending(state, trade.mint, 'sell')) continue;
      const forced = this.forcedSells.get(trade.mint);
      let reason: string;
      if (forced !== undefined) {
        reason = forced.reason;
      } else {
        reason = this.exitReason(state, trade, slot);
        if (reason === null) continue;
      }
      const priority = this.exitPriority(reason);
      if (reason === 'probe') {
        this.probeSellCount += 1;
        process.stderr.write(`PROBE sell ${trade.mint} slot ${slot}\n`);
      }
      const existing = plans.get(trade.mint);
      if (existing === undefined || priority < existing.priority) {
        plans.set(trade.mint, { mint: trade.mint, tokenAmount: position.token_amount, priority, reason });
      }
    }
    return plans;
  }

  private exitReason(state: BotState, trade: OpenTrade, slot: number): string | null {
    const curve = state.curves.get(trade.mint);
    if (curve === undefined) return 'stale';
    if (curve.complete) return null;
    const current = price(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (current <= 0) return 'drained';
    trade.peakPrice = Math.max(trade.peakPrice, current);
    const reserveSol = sol(curve.real_quote_reserves);
    if (reserveSol > GRADUATION_RESERVE_SOL) return 'graduation';
    if (current <= trade.entryPrice * STOP_LOSS) return 'stop_loss';
    if (trade.entryReserveSol > 0 && reserveSol <= trade.entryReserveSol * RESERVE_COLLAPSE) return 'reserve_collapse';
    if (current >= trade.entryPrice * TAKE_PROFIT) return 'take_profit';
    if (trade.peakPrice >= trade.entryPrice * TRAILING_PEAK && current <= trade.peakPrice * TRAILING_DRAWDOWN) {
      return 'trailing';
    }
    if (slot - trade.entrySlot > TIME_STOP_SLOTS && current < trade.entryPrice * 1.04) return 'time_stop';
    const stats = this.stats.get(trade.mint);
    const lastTrade = stats?.lastTradeSlot ?? curve.reserves_slot;
    if (slot - lastTrade > STALE_SLOTS) return 'stale';
    return null;
  }

  private exitPriority(reason: string): number {
    switch (reason) {
      case 'stop_loss':
        return 1;
      case 'reserve_collapse':
        return 2;
      case 'graduation':
        return 3;
      case 'take_profit':
        return 4;
      case 'trailing':
        return 5;
      case 'time_stop':
        return 6;
      case 'probe':
        return 0;
      case 'drained':
      case 'stale':
        return 7;
      default:
        return 8;
    }
  }

  private entryCandidates(state: BotState, batch: Batch, relaxed: boolean): Candidate[] {
    const mints = new Set<Pubkey>();
    for (const event of batch.events) {
      if (event.event === 'TradeEvent') mints.add(event.mint);
    }
    const candidates: Candidate[] = [];
    const minTrades = relaxed ? 14 : 25;
    const minBuyers = relaxed ? 10 : 16;
    const minShare = relaxed ? 0.68 : 0.72;
    const minReserve = relaxed ? 8 : 12;
    const maxReserve = relaxed ? 60 : 55;
    const minGrowth = relaxed ? 1.25 : 1.40;
    const maxGrowth = relaxed ? Number.POSITIVE_INFINITY : 2.60;
    const latestPeakFloor = relaxed ? 0.94 : 0.96;
    for (const mint of mints) {
      if (this.boughtMints.has(mint) || state.positions.has(mint) || hasPending(state, mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const stats = this.stats.get(mint);
      if (stats === undefined || stats.firstPrice <= 0) continue;
      const anchor = stats.createdSlot ?? stats.firstSeenSlot;
      const age = batch.slot - anchor;
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
      if (stats.tradeCount < minTrades) continue;
      if (stats.buyers.size < minBuyers) continue;
      const volume = stats.buySol + stats.sellSol;
      if (volume <= 0n) continue;
      const buyShare = Number(stats.buySol) / Number(volume);
      if (buyShare < minShare) continue;
      if (stats.buySol > 0n && stats.largestBuy * 100n > stats.buySol * 35n) continue;
      if (stats.realReserveSol < minReserve || stats.realReserveSol > maxReserve) continue;
      const latest = this.currentPrice(state, mint);
      if (latest <= 0) continue;
      const growth = latest / stats.firstPrice;
      if (growth < minGrowth || growth > maxGrowth) continue;
      if (stats.peakPrice <= 0 || latest < stats.peakPrice * latestPeakFloor) continue;
      if (stats.lastTradeSlot === null) continue;
      if (batch.slot - stats.lastTradeSlot > MAX_TRADE_GAP_SLOTS) continue;
      const reserveGrowth = stats.firstRealReserveSol > 0 ? stats.realReserveSol / stats.firstRealReserveSol : 0;
      const score = buyShare * 1000 + stats.buyers.size * 10 + Math.min(reserveGrowth, 10) * 10;
      const stake = this.stakeLamports(state, mint);
      if (stake === 0n) continue;
      candidates.push({ mint, score, stakeLamports: stake });
    }
    return candidates;
  }

  private reserveCapLamports(state: BotState, mint: Pubkey): bigint {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0n;
    const onePercent = (curve.real_quote_reserves * 100n) / 10_000n;
    const harness = state.maxBuyLamports(mint);
    return harness < onePercent ? harness : onePercent;
  }

  private stakeLamports(state: BotState, mint: Pubkey): bigint {
    const cap = this.reserveCapLamports(state, mint);
    if (cap <= 0n) return 0n;
    const stake = cap < MAX_STAKE_LAMPORTS ? cap : MAX_STAKE_LAMPORTS;
    return stake < MIN_STAKE_LAMPORTS ? 0n : stake;
  }

  private findProbe(state: BotState, batch: Batch): { mint: Pubkey } | null {
    let best: { mint: Pubkey; score: number } | null = null;
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      const mint = event.mint;
      if (this.boughtMints.has(mint) || state.positions.has(mint) || hasPending(state, mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (sol(curve.real_quote_reserves) < PROBE_MIN_RESERVE_SOL) continue;
      if (this.reserveCapLamports(state, mint) < PROBE_STAKE_LAMPORTS) continue;
      const stats = this.stats.get(mint);
      const buyShare = stats === undefined || stats.buySol + stats.sellSol <= 0n ? 0.5
        : Number(stats.buySol) / Number(stats.buySol + stats.sellSol);
      const score = buyShare * 1000 + (stats?.buyers.size ?? 0) * 10;
      if (best === null || score > best.score) best = { mint, score };
    }
    return best;
  }

  private hasPendingProbe(state: BotState): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy' && this.pendingBuys.get(pending.order.client_id)?.isProbe === true) return true;
    }
    return false;
  }

  private currentPrice(state: BotState, mint: Pubkey): number {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    return price(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  }

  private currentReserveSol(state: BotState, mint: Pubkey): number {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    return sol(curve.real_quote_reserves);
  }

  private cleanup(state: BotState, slot: number): void {
    for (const [mint, stats] of this.stats) {
      const anchor = stats.createdSlot ?? stats.firstSeenSlot;
      if (slot - anchor <= CLEANUP_AGE_SLOTS) continue;
      if (this.openTrades.has(mint) || hasPending(state, mint)) continue;
      this.stats.delete(mint);
    }
  }
}

const bot = new SecondWindBot();

await runBot({
  onHello: (state) => bot.onHello(state),
  onBatch: (state, batch) => bot.onBatch(state, batch),
  onDone: (state, done) => bot.onDone(state, done),
});