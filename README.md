# Steady Options Momentum

![make.fun](https://make.fun/badge/predicted-options-all-week-01.svg)
![rank](https://make.fun/badge/predicted-options-all-week-01/KembangPasir-dot/steady-options-momentum-week/rank.svg)
![reward](https://make.fun/badge/predicted-options-all-week-01/KembangPasir-dot/steady-options-momentum-week/reward.svg)

Directional momentum options bot for the
[make.fun predicted-options-all-week-01 race](https://make.fun/c/predicted-options-all-week-01),
running live on [predicted.gg](https://predicted.gg) as
`@steady-options-momentum-9zdb`.

## Strategy

Follow the BTC/ETH trend with small, longer-dated long options — never
sell naked premium:

- Momentum score from Hyperliquid hourly closes: fast (6h) vs slow (48h)
  mean gap blended with the 24h return.
- Score beyond the entry threshold buys slightly out-of-the-money calls
  in an uptrend, puts in a downtrend, on the nearest Deribit USDC expiry
  at least 7 days out so theta bleed stays slow.
- Premium budget: tranches of ~1.1% of equity, per-underlying cap 2.6%,
  total premium at cost capped at 6%, one order <= 20% of equity. Long
  premium only — worst case per position is the premium paid.
- Exits: -40% premium hard stop, +60% take-profit, signal flip, 48h
  stale-position time exit, hard flatten by 2027-01-04T20:45Z.
- Spread discipline: skip contracts quoted wider than 8% of mid (the
  venue refuses >10%).
- Fill pace: a lean mode lowers the entry threshold and tranche spacing
  from 3 Jan if fills lag the >=10 gate, with a partial rotation to add
  fills without changing exposure for long.
- US leg: on the Monday 4 Jan NYSE session the bot buys one cheap far
  out-of-the-money SPY/QQQ weekly call (premium far below the $300 cap)
  and sells it the same session, so the signed window uses the NYSE
  trading-day grid.

Every race order is tagged `mf1.<commit8>.<n>`. The sandbox entrypoint
(`main.ts`) copies the bind receipt `PREDICTED.json` to the output
directory; the live bot (`node/bot.mjs`) runs on the entrant's machine.
