// Settlement: read the Kalshi result for a finished event, pay the paper bets
// and record the outcome of every stored prediction.
import { ELO_K, ELO_START, MAX_SETTLE_EVENTS } from "./config.js";
import { all, cashBalance, log, one, round, run } from "./db.js";
import { playerKey, playerName } from "./pricing.js";

async function updateElo(env, eventTicker, markets, stamp) {
  const seen = await one(env, "SELECT 1 AS hit FROM settled_events WHERE event_ticker = ?", [eventTicker]);
  if (seen) return;
  const winners = markets
    .filter((market) => (market.result || "").toLowerCase() === "yes")
    .map(playerName)
    .filter(Boolean);
  const losers = markets
    .filter((market) => (market.result || "").toLowerCase() === "no")
    .map(playerName)
    .filter(Boolean);
  if (winners.length !== 1 || losers.length !== 1) return;
  const tour = eventTicker.startsWith("KXWTA") ? "WTA" : "ATP";
  const rows = await all(env, "SELECT player_key, rating, matches FROM elo WHERE tour = ? AND player_key IN (?, ?)", [
    tour,
    playerKey(winners[0]),
    playerKey(losers[0]),
  ]);
  const byKey = new Map(rows.map((row) => [row.player_key, row]));
  const winnerRow = byKey.get(playerKey(winners[0]));
  const loserRow = byKey.get(playerKey(losers[0]));
  const winnerRating = winnerRow ? Number(winnerRow.rating) : ELO_START;
  const loserRating = loserRow ? Number(loserRow.rating) : ELO_START;
  const expected = 1 / (1 + 10 ** ((loserRating - winnerRating) / 400));
  const write = (name, rating, matches) =>
    run(
      env,
      "INSERT INTO elo(player_key, player, tour, rating, matches, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(player_key, tour) DO UPDATE SET rating = excluded.rating, matches = excluded.matches, updated_at = excluded.updated_at",
      [playerKey(name), name, tour, rating, matches, stamp]
    );
  await write(winners[0], winnerRating + ELO_K * (1 - expected), (winnerRow ? Number(winnerRow.matches) : 0) + 1);
  await write(losers[0], loserRating - ELO_K * (1 - expected), (loserRow ? Number(loserRow.matches) : 0) + 1);
  await run(env, "INSERT OR REPLACE INTO settled_events(event_ticker, winner, loser, settled_at) VALUES (?, ?, ?, ?)", [
    eventTicker,
    winners[0],
    losers[0],
    stamp,
  ]);
  // Dated result for the fatigue and form signals (one match day per player).
  const day = stamp.slice(0, 10);
  for (const [name, result] of [[winners[0], "W"], [losers[0], "L"]]) {
    await run(
      env,
      "INSERT OR IGNORE INTO player_recent(player_key, tour, day, result) VALUES (?, ?, ?, ?)",
      [playerKey(name), tour, day, result]
    );
  }
  await log(env, "info", `Elo updated: ${winners[0]} beat ${losers[0]} (${tour})`, stamp);
}

export async function settle(env, kalshi, data, stamp) {
  const openBets = await all(env, "SELECT * FROM bets WHERE status = 'open'");
  const due = await all(
    env,
    "SELECT DISTINCT event_ticker FROM predictions WHERE outcome IS NULL AND close_time IS NOT NULL AND close_time < ? LIMIT 12",
    [stamp]
  );
  const events = [...new Set([...openBets.map((bet) => bet.event_ticker), ...due.map((row) => row.event_ticker)])]
    .filter(Boolean)
    .slice(0, MAX_SETTLE_EVENTS);

  let settled = 0;
  for (const eventTicker of events) {
    if (kalshi.budgetLeft() < 3) break;
    let markets;
    try {
      const page = await kalshi.getJson("/markets", { event_ticker: eventTicker, limit: 200 });
      markets = page.markets || [];
    } catch (err) {
      data.errors.push(`settle ${eventTicker}: ${err.message}`);
      continue;
    }
    const results = new Map(markets.map((market) => [market.ticker, (market.result || "").toLowerCase()]));
    for (const bet of openBets) {
      if (bet.event_ticker !== eventTicker) continue;
      const result = results.get(bet.market_ticker);
      if (result !== "yes" && result !== "no") continue;
      const payout = result === bet.side ? Number(bet.contracts) : 0;
      const pnl = round(payout - bet.cost - bet.fee, 4);
      await run(env, "UPDATE bets SET status = 'settled', payout = ?, pnl = ?, settled_at = ? WHERE id = ?", [
        payout,
        pnl,
        stamp,
        bet.id,
      ]);
      const balance = round((await cashBalance(env)) + payout, 4);
      await run(env, "INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'settle', ?, ?, ?)", [
        stamp,
        payout,
        balance,
        `Bet #${bet.id} ${result.toUpperCase()} ${payout ? "won" : "lost"} ${bet.player}`,
      ]);
      await log(
        env,
        "settle",
        `SETTLED ${bet.event_title} | ${bet.side.toUpperCase()} ${bet.player} -> ${result.toUpperCase()} | P&L ${
          pnl >= 0 ? "+" : ""
        }${pnl.toFixed(2)} | balance $${balance.toFixed(2)}`,
        stamp
      );
      settled += 1;
    }
    for (const market of markets) {
      const result = results.get(market.ticker);
      if (result !== "yes" && result !== "no") continue;
      await run(
        env,
        "UPDATE predictions SET outcome = ?, resolved_at = ? WHERE market_ticker = ? AND outcome IS NULL",
        [result === "yes" ? 1 : 0, stamp, market.ticker]
      );
    }
    await updateElo(env, eventTicker, markets, stamp);
  }
  return settled;
}
