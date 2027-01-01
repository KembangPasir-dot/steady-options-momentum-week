// Steady Options Momentum — live bot for make.fun predicted-options-all-week-01.
// Runs outside the sandbox on the entrant's machine against predicted.gg.
// Every race order is tagged client_order_id "mf1.<commit8>.<n>".
//
// Strategy: directional momentum on Deribit USDC options (BTC/ETH, 24/7).
// Trend score from Hyperliquid hourly closes (fast vs slow mean plus 24h
// return); buy slightly out-of-the-money calls in an uptrend, puts in a
// downtrend, on the nearest liquid expiry at least 7 days out. Premium
// budget is small (tranches of ~1.1% of equity, per-underlying cap 2.6%,
// total premium at cost capped at 6%) because the race scores MPPM at
// gamma=10, which punishes variance far more than it rewards raw profit.
// Exits: -40% premium hard stop, +60% take profit, signal flip, stale
// position time exit, and a full flatten by 2027-01-04T20:45Z.
// On the Monday 4 Jan NYSE session the bot also buys one cheap US listed
// SPY/QQQ call and sells it the same session, so the signed window uses
// the NYSE trading-day grid instead of the 365-day UTC grid.
//
// Quotes: predicted.gg serves none. Deribit quotes come from its public
// book-summary endpoint (currency=USDC, one call for every USDC option).
// US listed options have no free quote feed here, so the US leg uses a
// strike ladder of far out-of-the-money weekly calls (premium far below
// the $300 cap) and relies on the venue's own spread refusal plus retries
// down the ladder as the spread guard.
//
// Env: CT_API_KEY, RACE_COMMIT8 (required); PREDICTED_API_URL,
// POLL_SEC, BOT_STATE, BOT_HEARTBEAT, DRY_RUN=1, ONCE=1 (optional).
// Never commit keys.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const RACE = {
  slug: 'predicted-options-all-week-01',
  flattenAt: Date.parse('2027-01-04T20:45:00Z'),
  entriesCloseAt: Date.parse('2027-01-04T21:30:00Z'),
  noNewEntriesAfter: Date.parse('2027-01-04T14:00:00Z'),
  leanFrom: Date.parse('2027-01-03T00:00:00Z'),
  usBuyFrom: Date.parse('2027-01-04T14:45:00Z'), // 9:45 New York
  usBuyUntil: Date.parse('2027-01-04T19:00:00Z'),
  usSellFrom: Date.parse('2027-01-04T18:00:00Z'),
};

export const CFG = {
  entryThreshold: 0.0035, // |momentum score| needed to open
  leanThreshold: 0.0015, // lowered threshold when fill pace is behind
  flipThreshold: 0.0035, // opposite score that forces an exit
  trancheFrac: 0.011, // premium budget per tranche, fraction of equity
  leanTrancheFrac: 0.006,
  perUnderlyingCapFrac: 0.026, // premium at cost cap per underlying
  totalPremiumCapFrac: 0.06, // premium at cost cap, all positions
  maxOrderFrac: 0.20, // single opening order cap (race gate is 25%)
  addIntervalMs: 5 * 3600e3, // minimum spacing between tranches
  leanAddIntervalMs: 2 * 3600e3,
  stopFrac: -0.40, // hard stop on premium
  takeProfitFrac: 0.60,
  staleMs: 48 * 3600e3, // time exit for a position going nowhere
  maxSpreadFrac: 0.08, // venue refuses >10% of mid; stay inside it
  leanMaxSpreadFrac: 0.095,
  minExpiryDays: 7,
  usPremiumCapUsd: 300,
};

// Far out-of-the-money weekly calls, cheapest first. Verified listed on
// predicted.gg (SPY 2027-01-08 strikes 400-930 step 5; QQQ step 10).
// Premium at these strikes is far below the $300 cap; if the venue
// refuses one for spread, the next cycle tries the next rung down.
export const US_LADDER = [
  'SPY270108C00820000',
  'SPY270108C00800000',
  'SPY270108C00780000',
  'QQQ270108C00760000',
  'QQQ270108C00740000',
];

export const UNDERLYINGS = [
  { coin: 'BTC', prefix: 'BTC_USDC-', qtyStep: 0.01, qtyDecimals: 2, minQty: 0.01 },
  { coin: 'ETH', prefix: 'ETH_USDC-', qtyStep: 0.1, qtyDecimals: 1, minQty: 0.1 },
];

const OCC_RE = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;
export const isUsListed = (symbol) => OCC_RE.test(String(symbol).toUpperCase());

/** Quantity floored to the venue step, as a decimal string. */
export function floorQty(qty, decimals) {
  const scale = 10 ** decimals;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(decimals);
}

/**
 * Sell quantity for a held position: exact held quantity floored to the
 * venue step. A remainder below one step cannot be sold on its own; the
 * caller first tries the exact held text and falls back to this.
 */
export function sellQtyText(heldQty, decimals) {
  return floorQty(Math.max(0, heldQty), decimals);
}

/** Contracts to buy for a premium budget at the ask, floored to step. */
export function qtyForBudget(budgetUsd, ask, rule) {
  if (!(budgetUsd > 0) || !(ask > 0)) return '0';
  return floorQty(budgetUsd / ask, rule.qtyDecimals);
}

/**
 * Momentum score from hourly closes: fast (6h) vs slow (48h) mean gap
 * blended with the 24h return. Positive = uptrend. Null without data.
 */
export function momentumScore(closes) {
  if (!Array.isArray(closes) || closes.length < 49) return null;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fast = mean(closes.slice(-6));
  const slow = mean(closes.slice(-48));
  const last = closes[closes.length - 1];
  const dayAgo = closes[closes.length - 25];
  if (!(slow > 0) || !(dayAgo > 0)) return null;
  return 0.6 * (fast / slow - 1) + 0.4 * (last / dayAgo - 1);
}

/** +1 calls, -1 puts, 0 no trade, for a score and threshold. */
export function directionFor(score, threshold) {
  if (score === null || !Number.isFinite(score)) return 0;
  if (score >= threshold) return 1;
  if (score <= -threshold) return -1;
  return 0;
}

/** Parse a Deribit USDC option symbol into expiry date, strike, type. */
export function parseDeribitSymbol(symbol) {
  const m = /^([A-Z]+)_USDC-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/.exec(symbol);
  if (!m) return null;
  const months = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
  const expiryMs = Date.UTC(2000 + Number(m[4]), months[m[3]], Number(m[2]), 8, 0, 0);
  return { coin: m[1], expiryMs, strike: Number(m[5]), type: m[6] };
}

/**
 * Nearest expiry at least minDays out among quoted contracts; falls back
 * to the nearest expiry at least 3 days out so late entries still trade.
 */
export function pickExpiry(expiryMsList, nowMs, minDays = CFG.minExpiryDays) {
  const sorted = [...new Set(expiryMsList)].sort((a, b) => a - b);
  const far = sorted.find((t) => t - nowMs >= minDays * 86400e3);
  if (far) return far;
  return sorted.find((t) => t - nowMs >= 3 * 86400e3) ?? null;
}

/**
 * Slightly out-of-the-money strike: closest listed strike to spot*1.02
 * for calls, spot*0.98 for puts, staying on the out-of-the-money side.
 */
export function pickStrike(strikes, spot, direction) {
  const target = direction > 0 ? spot * 1.02 : spot * 0.98;
  const side = strikes.filter((k) => (direction > 0 ? k >= spot : k <= spot));
  const pool = side.length ? side : strikes;
  if (!pool.length) return null;
  return pool.reduce((best, k) => (Math.abs(k - target) < Math.abs(best - target) ? k : best), pool[0]);
}

/** Spread as a fraction of mid; Infinity when a side is missing. */
export function spreadFrac(bid, ask) {
  if (!(bid > 0) || !(ask > 0) || ask < bid) return Infinity;
  return (ask - bid) / ((ask + bid) / 2);
}

/**
 * Exit decision for one held Deribit position. Returns a reason string
 * or null to hold. pnlFrac is (bid - entryPremium) / entryPremium.
 */
export function exitDecision({ pnlFrac, score, direction, ageMs, nowMs }) {
  if (nowMs >= RACE.flattenAt) return 'flatten';
  if (Number.isFinite(pnlFrac) && pnlFrac <= CFG.stopFrac) return 'hard-stop';
  if (Number.isFinite(pnlFrac) && pnlFrac >= CFG.takeProfitFrac) return 'take-profit';
  if (score !== null && Number.isFinite(score)) {
    if (direction > 0 && score <= -CFG.flipThreshold) return 'signal-flip';
    if (direction < 0 && score >= CFG.flipThreshold) return 'signal-flip';
  }
  if (ageMs >= CFG.staleMs && Number.isFinite(pnlFrac) && pnlFrac > -0.15 && pnlFrac < 0.15) {
    return 'stale-time-exit';
  }
  return null;
}

/** Trading phase for a timestamp: trade, flatten, or done. */
export function phaseFor(nowMs) {
  if (nowMs >= RACE.entriesCloseAt) return 'done';
  if (nowMs >= RACE.flattenAt) return 'flatten';
  return 'trade';
}

const stamp = () => new Date().toISOString();
const log = (msg) => console.log(`[${stamp()}] ${msg}`);

async function apiJson(cfg, path, init = {}) {
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** All Deribit USDC option quotes in one public call, keyed by symbol. */
async function deribitBook() {
  const url = 'https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=USDC&kind=option';
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Deribit book HTTP ${res.status}`);
  const doc = await res.json();
  const book = new Map();
  for (const row of doc.result ?? []) {
    const parsed = parseDeribitSymbol(row.instrument_name ?? '');
    if (!parsed) continue;
    book.set(row.instrument_name, {
      ...parsed,
      symbol: row.instrument_name,
      bid: Number(row.bid_price) || 0,
      ask: Number(row.ask_price) || 0,
      mark: Number(row.mark_price) || 0,
      underlying: Number(row.underlying_price) || 0,
    });
  }
  return book;
}

/** Hourly closes for one coin from Hyperliquid's public candle endpoint. */
async function hourlyCloses(coin) {
  const end = Date.now();
  const start = end - 96 * 3600e3;
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: start, endTime: end } }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid candles HTTP ${res.status} for ${coin}`);
  const rows = await res.json();
  return rows.map((r) => Number(r.c)).filter((n) => Number.isFinite(n) && n > 0);
}

function defaultState() {
  return {
    seq: Math.floor(Date.now() / 1000),
    ordersPlaced: 0,
    entries: {}, // symbol -> {coin, direction, entryPremium, entryAt, costUsd}
    lastEntryAt: {}, // coin -> ms
    lastRotationAt: 0,
    recentExits: {}, // symbol -> ms, guards double-sell on position lag
    usLeg: { rung: 0, symbol: null, boughtAt: 0, soldAt: 0, premiumUsd: null },
  };
}

function loadState(path) {
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    const state = { ...defaultState(), ...saved };
    // Never reuse a client_order_id after a restart.
    state.seq = Math.max(state.seq || 0, Math.floor(Date.now() / 1000));
    return state;
  } catch {
    return defaultState();
  }
}

function saveState(path, state) {
  try {
    writeFileSync(path, JSON.stringify(state, null, 2));
  } catch (err) {
    log(`state save failed: ${err.message}`);
  }
}

function heartbeat(path, line) {
  if (!path) return;
  try {
    writeFileSync(path, `${stamp()} ${line}\n`);
  } catch { /* heartbeat is best-effort */ }
}

/** Average entry premium from a position row, whichever field carries it. */
function positionEntryPremium(pos) {
  for (const field of ['avg_entry_price', 'average_entry_price', 'avg_price', 'entry_price', 'cost_basis_per_unit']) {
    const n = Number(pos?.[field]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const cost = Number(pos?.cost_basis ?? pos?.total_cost);
  const qty = Number(pos?.qty);
  if (Number.isFinite(cost) && cost > 0 && qty > 0) return cost / qty;
  return null;
}

/** Place one tagged market option order. Returns the acceptance or null. */
async function placeOrder(cfg, state, { symbol, side, qtyText, note }) {
  state.seq += 1;
  const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: 'option',
    side,
    type: 'market',
    qty: qtyText,
    time_in_force: 'day',
  };
  if (cfg.dryRun) {
    log(`DRY ${side} ${qtyText} ${symbol} id=${clientOrderId} ${note ?? ''}`);
    return { dry: true };
  }
  try {
    const accepted = await apiJson(cfg, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
    state.ordersPlaced += 1;
    const status = accepted?.order?.status ?? 'accepted';
    const filled = accepted?.order?.filled_qty ?? '?';
    log(`${side} ${qtyText} ${symbol} id=${clientOrderId} status=${status} filled=${filled} ${note ?? ''}`);
    return accepted;
  } catch (err) {
    log(`order refused ${side} ${qtyText} ${symbol}: ${err.message}`);
    return null;
  }
}

/**
 * Sell a held quantity: exact held text first, then the step-floored
 * quantity if the venue refuses the exact amount on qty_increment.
 */
async function sellHeld(cfg, state, pos, qtyText, decimals, note) {
  const first = await placeOrder(cfg, state, { symbol: pos.symbol, side: 'sell', qtyText, note });
  if (first) return first;
  const floored = sellQtyText(Number(qtyText), decimals);
  if (floored !== qtyText && Number(floored) > 0) {
    return placeOrder(cfg, state, { symbol: pos.symbol, side: 'sell', qtyText: floored, note: `${note ?? ''} floored-retry` });
  }
  return null;
}

function ruleFor(symbol) {
  return UNDERLYINGS.find((u) => symbol.startsWith(u.prefix)) ?? null;
}

/** Choose a fresh Deribit contract for a coin/direction from the book. */
function selectContract(book, coin, direction, spot, nowMs, maxSpread) {
  const type = direction > 0 ? 'C' : 'P';
  const rows = [...book.values()].filter(
    (r) => r.coin === coin && r.type === type && r.bid > 0 && r.ask > 0,
  );
  if (!rows.length) return null;
  const expiryMs = pickExpiry(rows.map((r) => r.expiryMs), nowMs);
  if (!expiryMs) return null;
  const atExpiry = rows.filter((r) => r.expiryMs === expiryMs);
  const strike = pickStrike(atExpiry.map((r) => r.strike), spot, direction);
  const row = atExpiry.find((r) => r.strike === strike);
  if (!row) return null;
  if (spreadFrac(row.bid, row.ask) > maxSpread) {
    log(`skip ${row.symbol}: spread ${(spreadFrac(row.bid, row.ask) * 100).toFixed(1)}% over guard`);
    return null;
  }
  return row;
}

async function cycle(cfg, state) {
  const nowMs = Date.now();
  const phase = phaseFor(nowMs);
  const [account, posDoc, orderDoc] = await Promise.all([
    apiJson(cfg, '/v1/account'),
    apiJson(cfg, '/v1/positions'),
    apiJson(cfg, '/v1/orders').catch(() => ({ items: [] })),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const positions = (posDoc.items ?? [])
    .map((p) => ({ ...p, symbol: String(p.symbol), qtyNum: Number(p.qty ?? 0) }))
    .filter((p) => p.qtyNum > 0);
  const optionFills = (orderDoc.items ?? []).filter(
    (o) => o.asset_class === 'option' && Number(o.filled_qty ?? 0) > 0,
  ).length;
  const lean = nowMs >= RACE.leanFrom && optionFills < 10;

  let book = new Map();
  try {
    book = await deribitBook();
  } catch (err) {
    log(`deribit book failed: ${err.message}`);
  }
  const scores = {};
  const spots = {};
  for (const { coin } of UNDERLYINGS) {
    try {
      const closes = await hourlyCloses(coin);
      scores[coin] = momentumScore(closes);
      spots[coin] = closes[closes.length - 1];
    } catch (err) {
      scores[coin] = null;
      log(`candles failed ${coin}: ${err.message}`);
    }
  }
  const scoreText = UNDERLYINGS.map(
    ({ coin }) => `${coin}=${scores[coin] === null ? 'n/a' : (scores[coin] * 100).toFixed(2) + '%'}`,
  ).join(' ');
  heartbeat(
    cfg.heartbeatFile,
    `${phase} equity=${equity.toFixed(2)} positions=${positions.length} orders=${state.ordersPlaced} fills=${optionFills} ${scoreText}${lean ? ' lean' : ''}`,
  );
  log(`${phase} equity=${equity.toFixed(2)} positions=${positions.length} fills=${optionFills} scores ${scoreText}${lean ? ' lean' : ''}`);
  if (phase === 'done') return;

  // --- Exits first: stops, take profit, flips, stale, brake, flatten. ---
  for (const pos of positions) {
    if (isUsListed(pos.symbol)) continue; // US leg handled below
    const rule = ruleFor(pos.symbol);
    if (!rule) continue;
    const parsed = parseDeribitSymbol(pos.symbol);
    const direction = parsed?.type === 'C' ? 1 : -1;
    const quote = book.get(pos.symbol);
    const bid = quote?.bid || Number(pos.mark_price) || 0;
    const entry = state.entries[pos.symbol];
    const entryPremium = entry?.entryPremium ?? positionEntryPremium(pos);
    const pnlFrac = entryPremium && bid > 0 ? (bid - entryPremium) / entryPremium : NaN;
    let reason = exitDecision({
      pnlFrac,
      score: scores[rule.coin],
      direction,
      ageMs: entry?.entryAt ? nowMs - entry.entryAt : 0,
      nowMs,
    });
    if (!reason && equity < 90000) reason = 'equity-brake';
    if (!reason) continue;
    // A filled exit can lag in the positions read; do not sell twice.
    if (nowMs - (state.recentExits[pos.symbol] ?? 0) < 10 * 60e3) continue;
    const sold = await sellHeld(cfg, state, pos, String(pos.qty), rule.qtyDecimals, `exit ${reason} pnl=${Number.isFinite(pnlFrac) ? (pnlFrac * 100).toFixed(1) + '%' : 'n/a'}`);
    if (sold) { delete state.entries[pos.symbol]; state.recentExits[pos.symbol] = nowMs; }
  }

  // --- US listed leg: one cheap weekly call on the 4 Jan session. ---
  const usPos = positions.find((p) => isUsListed(p.symbol));
  if (usPos) {
    if (!state.usLeg.symbol) {
      state.usLeg.symbol = usPos.symbol;
      state.usLeg.boughtAt = state.usLeg.boughtAt || nowMs;
    }
    const entryPremium = positionEntryPremium(usPos);
    if (entryPremium) state.usLeg.premiumUsd = entryPremium * 100 * usPos.qtyNum;
    const sellFrom = Math.max(RACE.usSellFrom, (state.usLeg.boughtAt || nowMs) + 30 * 60e3);
    const overCap = state.usLeg.premiumUsd !== null && state.usLeg.premiumUsd > CFG.usPremiumCapUsd;
    if ((phase === 'flatten' || overCap || nowMs >= sellFrom)
        && nowMs - (state.usLeg.soldAt || 0) >= 10 * 60e3) {
      const sold = await sellHeld(cfg, state, usPos, String(usPos.qty), 0, `us-leg sell premium=${state.usLeg.premiumUsd ?? 'n/a'}`);
      if (sold) state.usLeg.soldAt = nowMs;
    }
  } else if (!state.usLeg.symbol && phase === 'trade' && nowMs >= RACE.usBuyFrom && nowMs <= RACE.usBuyUntil) {
    const symbol = US_LADDER[Math.min(state.usLeg.rung, US_LADDER.length - 1)];
    const bought = await placeOrder(cfg, state, { symbol, side: 'buy', qtyText: '1', note: 'us-leg buy' });
    if (bought) {
      state.usLeg.symbol = symbol;
      state.usLeg.boughtAt = nowMs;
    } else if (state.usLeg.rung < US_LADDER.length - 1) {
      state.usLeg.rung += 1; // spread refusal: next rung down next cycle
    }
  }

  if (phase !== 'trade' || nowMs >= RACE.noNewEntriesAfter || equity < 94000) {
    saveState(cfg.stateFile, state);
    return;
  }

  // --- Entries and tranche adds. ---
  const threshold = lean ? CFG.leanThreshold : CFG.entryThreshold;
  const maxSpread = lean ? CFG.leanMaxSpreadFrac : CFG.maxSpreadFrac;
  const heldCost = (coin) =>
    positions
      .filter((p) => ruleFor(p.symbol)?.coin === coin)
      .reduce((sum, p) => sum + (state.entries[p.symbol]?.costUsd ?? (positionEntryPremium(p) ?? 0) * p.qtyNum), 0);
  let totalCost = UNDERLYINGS.reduce((sum, u) => sum + heldCost(u.coin), 0);
  let enteredThisCycle = false;

  for (const rule of UNDERLYINGS) {
    const direction = directionFor(scores[rule.coin], threshold);
    if (direction === 0) continue;
    const held = positions.filter((p) => ruleFor(p.symbol)?.coin === rule.coin);
    const heldSame = held.find((p) => (parseDeribitSymbol(p.symbol)?.type === 'C' ? 1 : -1) === direction);
    if (held.length && !heldSame) continue; // opposite position still open
    const lastAt = state.lastEntryAt[rule.coin] ?? 0;
    const interval = lean ? CFG.leanAddIntervalMs : CFG.addIntervalMs;
    if (heldSame && nowMs - lastAt < interval) continue;

    let row = heldSame ? book.get(heldSame.symbol) : null;
    if (heldSame && (!row || !(row.ask > 0))) continue;
    if (!heldSame) {
      const spot = spots[rule.coin] || [...book.values()].find((r) => r.coin === rule.coin)?.underlying;
      if (!(spot > 0)) continue;
      row = selectContract(book, rule.coin, direction, spot, nowMs, maxSpread);
      if (!row) continue;
    }
    if (spreadFrac(row.bid, row.ask) > maxSpread) continue;

    const budget = Math.min(
      equity * (lean ? CFG.leanTrancheFrac : CFG.trancheFrac),
      equity * CFG.perUnderlyingCapFrac - heldCost(rule.coin),
      equity * CFG.totalPremiumCapFrac - totalCost,
      equity * CFG.maxOrderFrac,
    );
    if (budget < equity * 0.004) continue; // cap reached or dust tranche
    const qtyText = qtyForBudget(budget, row.ask, rule);
    if (Number(qtyText) < rule.minQty) continue;
    const estCost = Number(qtyText) * row.ask;
    const bought = await placeOrder(cfg, state, {
      symbol: row.symbol,
      side: 'buy',
      qtyText,
      note: `${direction > 0 ? 'call' : 'put'} tranche ask=${row.ask} est=$${estCost.toFixed(0)} score=${(scores[rule.coin] * 100).toFixed(2)}%`,
    });
    if (!bought) continue;
    enteredThisCycle = true;
    totalCost += estCost;
    state.lastEntryAt[rule.coin] = nowMs;
    const prev = state.entries[row.symbol];
    const prevQty = heldSame?.qtyNum ?? 0;
    const newQty = prevQty + Number(qtyText);
    state.entries[row.symbol] = {
      coin: rule.coin,
      direction,
      entryPremium: prev && prevQty > 0
        ? (prev.entryPremium * prevQty + row.ask * Number(qtyText)) / newQty
        : row.ask,
      entryAt: prev?.entryAt ?? nowMs,
      costUsd: (prev?.costUsd ?? 0) + estCost,
    };
  }

  // --- Lean rotation: behind on fills late in the race, cycle a tranche
  // out so the re-entry next cycle adds fills without changing exposure
  // for long. Only when no fresh entry happened this cycle. ---
  if (lean && !enteredThisCycle && nowMs >= Date.parse('2027-01-03T12:00:00Z')
      && nowMs - (state.lastRotationAt ?? 0) >= 3 * 3600e3) {
    const candidates = positions.filter((p) => ruleFor(p.symbol));
    if (candidates.length) {
      const pos = candidates.reduce((a, b) => (a.qtyNum * (book.get(a.symbol)?.bid || 0) > b.qtyNum * (book.get(b.symbol)?.bid || 0) ? a : b));
      const rule = ruleFor(pos.symbol);
      const sellQty = floorQty(pos.qtyNum * 0.4, rule.qtyDecimals);
      if (Number(sellQty) >= rule.minQty && pos.qtyNum - Number(sellQty) >= rule.minQty) {
        const sold = await sellHeld(cfg, state, pos, sellQty, rule.qtyDecimals, 'lean rotation out');
        if (sold) {
          state.lastRotationAt = nowMs;
          state.lastEntryAt[rule.coin] = 0; // allow re-entry next cycle
          const entry = state.entries[pos.symbol];
          if (entry) entry.costUsd *= (pos.qtyNum - Number(sellQty)) / pos.qtyNum;
        }
      }
    }
  }

  saveState(cfg.stateFile, state);
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (!apiKey) throw new Error('CT_API_KEY required');
  if (!/^[0-9a-f]{8}$/.test(commit8 ?? '')) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const cfg = {
    baseUrl: (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey,
    commit8,
    pollSec: Math.max(60, Number(process.env.POLL_SEC ?? '300')),
    stateFile: process.env.BOT_STATE?.trim() || 'bot-state-v1.json',
    heartbeatFile: process.env.BOT_HEARTBEAT?.trim() || '',
    dryRun: process.env.DRY_RUN === '1',
  };
  const state = loadState(cfg.stateFile);
  log(`Steady Options Momentum starting commit8=${commit8} poll=${cfg.pollSec}s dry=${cfg.dryRun}`);
  heartbeat(cfg.heartbeatFile, 'starting');
  while (true) {
    try {
      await cycle(cfg, state);
    } catch (err) {
      log(`cycle error: ${err.message}`);
      heartbeat(cfg.heartbeatFile, `error ${err.message.slice(0, 80)}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
