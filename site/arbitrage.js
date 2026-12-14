// Structural arbitrage across complementary Kalshi match contracts, plus
// price & orderbook momentum scoring.
import { MAX_ARB_STAKE_FRACTION, MIN_ARB_EDGE, MIN_STAKE } from "./config.js";
import { round } from "./db.js";
import { feeCents } from "./pricing.js";

// Compute short-term price & orderbook momentum from Kalshi market snapshot + rolling ticks.
export function marketMomentum(row, prevTick) {
  let priceDelta = 0;
  if (prevTick && prevTick.mid !== null && row.mid !== null) {
    priceDelta = row.mid - prevTick.mid;
  } else if (row.prev_price !== null && row.prev_price !== undefined && row.mid !== null) {
    priceDelta = row.mid - row.prev_price;
  }

  const bidSize = Number(row.bid_size) || 0;
  const askSize = Number(row.ask_size) || 0;
  const totalDepth = bidSize + askSize;
  const imbalance = totalDepth >= 10 ? (bidSize - askSize) / totalDepth : 0;

  // Bounded logit adjustment: strong orderbook imbalance + short-term price steam.
  const steamBoost = Math.max(-0.1, Math.min(0.1, (priceDelta / 100) * 1.2));
  const obBoost = Math.max(-0.08, Math.min(0.08, imbalance * 0.1));
  const adjust = round(steamBoost + obBoost, 4);

  return {
    adjust,
    priceDelta: round(priceDelta, 2),
    imbalance: round(imbalance, 3),
  };
}

function sizePair(askA, askB, equity, cash) {
  const unitSum = (askA + askB) / 100;
  if (!(unitSum > 0 && unitSum < 1)) return null;
  const budget = Math.min(cash, equity * MAX_ARB_STAKE_FRACTION);
  let contracts = Math.floor(budget / unitSum);
  while (contracts > 0) {
    const costA = round((contracts * askA) / 100, 4);
    const feeA = round(feeCents(askA, contracts) / 100, 4);
    const costB = round((contracts * askB) / 100, 4);
    const feeB = round(feeCents(askB, contracts) / 100, 4);
    const totalCost = round(costA + feeA + costB + feeB, 4);
    const guaranteedPayout = contracts;
    const profit = round(guaranteedPayout - totalCost, 4);
    const roi = totalCost > 0 ? round(profit / totalCost, 4) : 0;
    if (totalCost <= cash && totalCost >= MIN_STAKE && roi >= MIN_ARB_EDGE && profit > 0) {
      return { contracts, costA, feeA, costB, feeB, totalCost, profit, roi };
    }
    contracts -= 1;
  }
  return null;
}

// Scan 2-player Kalshi match pairs for structural risk-free arbitrage:
// 1) Cross-market Player A YES + Player B YES < 100c
// 2) Cross-market Player A NO + Player B NO < 100c
export function findArbitrageOpportunities(groups, equity, cash) {
  const opportunities = [];
  for (const [eventTicker, rows] of groups) {
    if (!rows || rows.length < 2) continue;
    const active = rows.filter((r) => r.status === "active");
    if (active.length < 2) continue;
    const [a, b] = active;
    if (!a.ticker || !b.ticker || a.ticker === b.ticker) continue;

    if (a.ask > 0 && b.ask > 0 && a.ask + b.ask < 100) {
      const sized = sizePair(a.ask, b.ask, equity, cash);
      if (sized) {
        opportunities.push({
          kind: "dual_yes",
          eventTicker,
          legs: [
            { row: a, side: "yes", ask: a.ask, cost: sized.costA, fee: sized.feeA },
            { row: b, side: "yes", ask: b.ask, cost: sized.costB, fee: sized.feeB },
          ],
          ...sized,
        });
      }
    }
    if (a.no_ask > 0 && b.no_ask > 0 && a.no_ask + b.no_ask < 100) {
      const sized = sizePair(a.no_ask, b.no_ask, equity, cash);
      if (sized) {
        opportunities.push({
          kind: "dual_no",
          eventTicker,
          legs: [
            { row: a, side: "no", ask: a.no_ask, cost: sized.costA, fee: sized.feeA },
            { row: b, side: "no", ask: b.no_ask, cost: sized.costB, fee: sized.feeB },
          ],
          ...sized,
        });
      }
    }
  }
  opportunities.sort((x, y) => y.roi - x.roi);
  return opportunities;
}
