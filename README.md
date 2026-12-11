# Pump Paper Sprint — broad-launch paper trading bot

![make.fun competition](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)
![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/imart2/pump-paper-sprint-azazex/rank.svg)
![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/imart2/pump-paper-sprint-azazex/reward.svg)

Entry for the [make.fun](https://make.fun/competitions/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
competition "Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid"
(`pumpfun-replay/v2`): an autonomous bot that paper-trades pump.fun bonding
curves on a replay of real Solana chain data, ranked on net PnL over a
six-hour final window.

## Strategy

Most bonding curves die, and curve fees (~1.25% per side) mean a round trip
needs roughly +2.6% just to break even, so the bot is selective:

- **Tier A (conviction):** broad organic launches only — at least 12 distinct
  buyers in the first slots, no single buy above 2.5 SOL (no whale/bundle
  dominating), real reserve at least 6 SOL, creator not selling, sellers not
  yet active. Stake scales with the harness cap of 1% of real reserve.
- **Tier B (guardrail filler):** decent launches at a tiny 0.02 SOL stake, so
  the entry clears the guardrail (round trips on at least 20 distinct mints)
  with margin in a six-hour window. If entry pace falls behind one per 4000
  slots, Tier B thresholds relax slightly; the stake stays tiny so filler
  cannot dominate PnL.
- **Exits are mechanical and quick:** take profit, stop loss, a trailing stop
  once in profit, a time stop, a dead-curve exit, and a momentum-death exit.
  Winners on pump.fun round-trip fast; holding for hours gives gains back.
- One entry per mint, at most five open positions, fully deterministic
  (no clock, no environment, no randomness).

## Layout

- `main.ts` — the bot (Node 22, TypeScript as-is, no dependencies).
- `vendor/makefun-bot.ts` — the competition SDK shim, copied unchanged from
  the kit.

## License

MIT — see [LICENSE](LICENSE).
