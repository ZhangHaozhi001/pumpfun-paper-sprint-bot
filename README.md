# Pump.fun Paper Trading Sprint Bot

A deterministic paper-trading bot for the pump.fun bonding-curve replay. It only trades coins created inside the window, and only after a coin has proven itself: at least 10 SOL of real reserves, at least 50 trades from at least 50 distinct buyers, a price already up 20% or more from its first trade without fading from its peak, and a recent 40-slot window where buy quote volume is at least twice the sell side with the price still rising. Positions are 0.1 SOL (capped by the 1%-of-reserves rule), at most 5 open. Exits are mechanical: take profit at +35%, a hard stop at −6%, a trailing stop after a +20% run, and a time stop after 1200 slots without progress. Late in the window, a near-primary quality tier at half stake tops up the round-trip count so the 20-coin breadth guardrail is met. No clock, no randomness: the same event stream always produces the same orders.

![Competition](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)
![Rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/ZhangHaozhi001/pumpfun-paper-sprint-bot/rank.svg)
![Reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/ZhangHaozhi001/pumpfun-paper-sprint-bot/reward.svg)

Bounty: https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05
