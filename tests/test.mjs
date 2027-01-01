// Offline tests for Steady Options Momentum pure functions.
// Run: node tests/test.mjs
import assert from 'node:assert/strict';
import {
  CFG, RACE, US_LADDER, directionFor, exitDecision, floorQty, isUsListed,
  momentumScore, parseDeribitSymbol, phaseFor, pickExpiry, pickStrike,
  qtyForBudget, sellQtyText, spreadFrac,
} from '../node/bot.mjs';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${name}`);
}

check('floorQty floors to venue steps', () => {
  assert.equal(floorQty(0.759, 2), '0.75');
  assert.equal(floorQty(18.09, 1), '18.0');
  assert.equal(floorQty(2.999, 0), '2');
});

check('sellQtyText floors held qty, never rounds up', () => {
  assert.equal(sellQtyText(0.75, 2), '0.75');
  assert.equal(sellQtyText(18.0, 1), '18.0');
  assert.equal(sellQtyText(1, 0), '1');
  assert.equal(sellQtyText(0.001, 2), '0.00');
});

check('qtyForBudget sizes premium tranches', () => {
  const btc = { qtyDecimals: 2 };
  const eth = { qtyDecimals: 1 };
  assert.equal(qtyForBudget(1100, 1465, btc), '0.75');
  assert.equal(qtyForBudget(1100, 61, eth), '18.0');
  assert.equal(qtyForBudget(1100, 0, btc), '0');
  // A full tranche never exceeds the 20% single-order cap at $100k.
  assert.ok(0.75 * 1465 <= 100000 * CFG.maxOrderFrac);
});

check('momentumScore signs trends', () => {
  const up = Array.from({ length: 72 }, (_, i) => 100 + i * 0.2);
  const down = Array.from({ length: 72 }, (_, i) => 120 - i * 0.2);
  const flat = Array.from({ length: 72 }, () => 100);
  assert.ok(momentumScore(up) > 0.01);
  assert.ok(momentumScore(down) < -0.01);
  assert.equal(momentumScore(flat), 0);
  assert.equal(momentumScore([1, 2, 3]), null);
});

check('directionFor thresholds', () => {
  assert.equal(directionFor(0.01, CFG.entryThreshold), 1);
  assert.equal(directionFor(-0.01, CFG.entryThreshold), -1);
  assert.equal(directionFor(0.001, CFG.entryThreshold), 0);
  assert.equal(directionFor(null, CFG.entryThreshold), 0);
});

check('parseDeribitSymbol', () => {
  const p = parseDeribitSymbol('BTC_USDC-8JAN27-50000-C');
  assert.equal(p.coin, 'BTC');
  assert.equal(p.strike, 50000);
  assert.equal(p.type, 'C');
  assert.equal(p.expiryMs, Date.UTC(2027, 0, 8, 8));
  assert.equal(parseDeribitSymbol('SPY270108C00820000'), null);
});

check('pickExpiry prefers >=7 days, falls back to >=3', () => {
  const now = Date.parse('2027-01-01T01:40:00Z');
  const jan4 = Date.UTC(2027, 0, 4, 8);
  const jan8 = Date.UTC(2027, 0, 8, 8);
  const jan15 = Date.UTC(2027, 0, 15, 8);
  assert.equal(pickExpiry([jan4, jan8, jan15], now), jan8);
  const jan2 = Date.parse('2027-01-02T12:00:00Z');
  assert.equal(pickExpiry([jan4, jan8, jan15], jan2), jan15);
  assert.equal(pickExpiry([jan4], jan2), null);
});

check('pickStrike stays slightly out of the money', () => {
  const strikes = [44000, 46000, 48000, 49000, 50000, 52000, 54000];
  assert.equal(pickStrike(strikes, 49145, 1), 50000);
  assert.equal(pickStrike(strikes, 49145, -1), 48000);
  const ethStrikes = [1400, 1500, 1600, 1700, 1800];
  assert.equal(pickStrike(ethStrikes, 1587, 1), 1600);
  assert.equal(pickStrike(ethStrikes, 1587, -1), 1500);
});

check('spreadFrac guard math', () => {
  assert.ok(Math.abs(spreadFrac(1155, 1180) - 0.0214) < 0.001);
  assert.equal(spreadFrac(0, 1180), Infinity);
  assert.equal(spreadFrac(1200, 1180), Infinity);
});

check('exitDecision stops, profits, flips, flatten', () => {
  const now = Date.parse('2027-01-02T00:00:00Z');
  const base = { score: -0.01, direction: -1, ageMs: 3600e3, nowMs: now };
  assert.equal(exitDecision({ ...base, pnlFrac: -0.41 }), 'hard-stop');
  assert.equal(exitDecision({ ...base, pnlFrac: 0.61 }), 'take-profit');
  assert.equal(exitDecision({ ...base, pnlFrac: 0.05, score: 0.01 }), 'signal-flip');
  assert.equal(exitDecision({ ...base, pnlFrac: 0.05 }), null);
  assert.equal(
    exitDecision({ ...base, pnlFrac: 0.05, nowMs: RACE.flattenAt }),
    'flatten',
  );
  assert.equal(
    exitDecision({ ...base, pnlFrac: 0.02, ageMs: 49 * 3600e3 }),
    'stale-time-exit',
  );
});

check('phaseFor and US ladder', () => {
  assert.equal(phaseFor(Date.parse('2027-01-02T00:00:00Z')), 'trade');
  assert.equal(phaseFor(RACE.flattenAt), 'flatten');
  assert.equal(phaseFor(RACE.entriesCloseAt), 'done');
  for (const symbol of US_LADDER) assert.ok(isUsListed(symbol), symbol);
  assert.ok(!isUsListed('BTC_USDC-8JAN27-50000-C'));
});

check('exit sizing across tranches and rotation (offline simulation)', () => {
  // BTC: three tranches at step 0.01, rotation sells 40%, exit sells rest.
  let held = 0;
  for (const budget of [1100, 1100, 400]) held += Number(qtyForBudget(budget, 1465, { qtyDecimals: 2 }));
  assert.equal(held.toFixed(2), '1.77');
  const rotation = floorQty(held * 0.4, 2);
  assert.equal(rotation, '0.70');
  held -= Number(rotation);
  assert.equal(sellQtyText(held, 2), '1.07');
  // ETH: step 0.1 the whole way, remainder never stranded above a step.
  let ethHeld = 0;
  for (const budget of [1100, 1100, 400]) ethHeld += Number(qtyForBudget(budget, 61, { qtyDecimals: 1 }));
  assert.equal(ethHeld.toFixed(1), '42.5');
  const ethRotation = floorQty(ethHeld * 0.4, 1);
  ethHeld -= Number(ethRotation);
  assert.equal(sellQtyText(ethHeld, 1), '25.5');
  // US listed: whole contracts only.
  assert.equal(sellQtyText(1, 0), '1');
});

check('premium caps bind before the race order gate', () => {
  const equity = 100000;
  assert.ok(CFG.perUnderlyingCapFrac * 2 <= CFG.totalPremiumCapFrac + 0.001);
  assert.ok(CFG.trancheFrac < CFG.perUnderlyingCapFrac);
  assert.ok(CFG.maxOrderFrac < 0.25); // race gate: one opening order <=25%
  assert.ok(equity * CFG.totalPremiumCapFrac <= equity * 0.10); // spec cap 10%
});

check('US leg timing sits inside the 4 Jan NYSE session', () => {
  // Regular session 9:30-16:00 New York = 14:30-21:00 UTC in January.
  assert.ok(RACE.usBuyFrom >= Date.parse('2027-01-04T14:30:00Z'));
  assert.ok(RACE.usBuyUntil < RACE.flattenAt);
  assert.ok(RACE.usSellFrom < RACE.flattenAt);
  assert.ok(RACE.flattenAt < RACE.entriesCloseAt);
  assert.ok(RACE.noNewEntriesAfter < RACE.usBuyFrom);
});

console.log(`\n${passed} tests passed`);
