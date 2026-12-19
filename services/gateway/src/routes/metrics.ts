import type { FastifyInstance } from "fastify";
import {
  getAgentDayMetrics,
  getDb,
  getFastTableCount,
  getFundingState,
  TREASURY_SCOPE,
} from "@airchive/db";

type CountRow = { total: string | number } | undefined;

interface DailyTxAggregateRow {
  total: string | number;
  total_bytes: string | number;
  total_sats: string | number;
  mined: string | number;
  failed: string | number;
  pending: string | number;
}

/**
 * The writer only re-evaluates funding on its own cadence, so a stale row means
 * the writer is not running rather than that funding is fine.
 */
const FUNDING_STALE_AFTER_MS = 120_000;
/**
 * Dashboard clients poll metrics and funding every few seconds. A short
 * server-side TTL with in-flight deduplication absorbs concurrent tabs without
 * noticeable staleness.
 */
const METRICS_CACHE_TTL_MS = 5_000;

function createTtlCache<T>(ttlMs: number) {
  let cached: { key: string; expiresAt: number; value: T } | null = null;
  let inFlight: { key: string; promise: Promise<T> } | null = null;

  return async (key: string, loader: () => Promise<T>): Promise<T> => {
    const now = Date.now();
    if (cached && cached.key === key && now < cached.expiresAt) {
      return cached.value;
    }
    if (inFlight && inFlight.key === key) {
      return inFlight.promise;
    }
    const promise = loader().then((value) => {
      cached = { key, expiresAt: Date.now() + ttlMs, value };
      return value;
    });
    inFlight = { key, promise };
    try {
      return await promise;
    } finally {
      if (inFlight?.promise === promise) {
        inFlight = null;
      }
    }
  };
}

export async function metricsRoutes(app: FastifyInstance): Promise<void> {
  const startTime = Date.now();
  const metricsCache = createTtlCache<Record<string, unknown>>(METRICS_CACHE_TTL_MS);
  const fundingCache = createTtlCache<Record<string, unknown>>(METRICS_CACHE_TTL_MS);

  app.get("/api/metrics", async (_request, reply) => {
    const todayStartMs = new Date();
    todayStartMs.setUTCHours(0, 0, 0, 0);
    const todayEpoch = todayStartMs.getTime();

    const data = await metricsCache(String(todayEpoch), async () => {
      const db = getDb();

      const [dailyAgg, aircraftCount, pendingTotal, recentTxCount] = await Promise.all([
        db("tx_results")
          .where("timestamp", ">=", todayEpoch)
          .select(
            db.raw("count(*)::bigint as total"),
            db.raw("coalesce(sum(size_bytes), 0)::bigint as total_bytes"),
            db.raw("coalesce(sum(fee_sats), 0)::bigint as total_sats"),
            db.raw("count(*) filter (where status = 'MINED')::bigint as mined"),
            db.raw("count(*) filter (where status = 'FAILED')::bigint as failed"),
            db.raw("count(*) filter (where status = 'SEEN_ON_NETWORK')::bigint as pending"),
          )
          .first() as Promise<DailyTxAggregateRow | undefined>,
        db("aircraft_config")
          .where({ enabled: true })
          .count("* as total")
          .first() as Promise<CountRow>,
        getFastTableCount(db, "pending_writes"),
        // created_at is `timestamp without time zone` written by the database's
        // own now(). Comparing it against a JS Date makes the answer depend on
        // the gateway container's clock and timezone, which is how this reads
        // zero on a busy system. Let Postgres evaluate the window instead.
        db("tx_results")
          .whereRaw("created_at >= now() - interval '60 seconds'")
          .count("* as total")
          .first() as Promise<CountRow>,
      ]);

      return {
        transactions_today: Number(dailyAgg?.total ?? 0),
        bytes_on_chain_today: Number(dailyAgg?.total_bytes ?? 0),
        bsv_cost_today_sats: Number(dailyAgg?.total_sats ?? 0),
        active_aircraft: Number(aircraftCount?.total ?? 0),
        pending_writes: pendingTotal,
        mined_today: Number(dailyAgg?.mined ?? 0),
        pending_today: Number(dailyAgg?.pending ?? 0),
        failed_today: Number(dailyAgg?.failed ?? 0),
        tx_per_second: Number(recentTxCount?.total ?? 0) / 60,
      };
    });

    return reply.send({
      success: true,
      data,
    });
  });

  /**
   * Day totals for the Agent Marketplace tiles. Same UTC day boundary as
   * `/api/metrics`, so Analytics "Today" and marketplace "Today" agree.
   */
  app.get("/api/agents/metrics", async (_request, reply) => {
    const db = getDb();
    const todayStartMs = new Date();
    todayStartMs.setUTCHours(0, 0, 0, 0);

    try {
      const metrics = await getAgentDayMetrics(db, todayStartMs.getTime());
      return reply.send({
        success: true,
        data: {
          payments_today: metrics.payments,
          earned_sats_today: metrics.earnedSats,
          spent_sats_today: metrics.spentSats,
          discoveries_today: metrics.discoveries,
        },
      });
    } catch (err) {
      // Pre-migration deployments should degrade to session counters rather
      // than break the whole dashboard poll loop.
      return reply.status(503).send({
        success: false,
        error:
          err instanceof Error ? err.message : "Agent metrics unavailable",
      });
    }
  });

  app.get("/api/system/funding", async (_request, reply) => {
    const data = await fundingCache("funding", async () => {
      const db = getDb();
      const row = await getFundingState(db, TREASURY_SCOPE).catch(() => undefined);

      if (!row) {
        return {
          state: "UNKNOWN",
          reason: "The blockchain writer has not reported funding health yet",
          treasury_address: null,
          balance_sats: 0,
          utxo_count: 0,
          runway_hours: null,
          pending_writes: 0,
          stale: true,
        };
      }

      const [pendingTotal, dryAircraft] = await Promise.all([
        getFastTableCount(db, "pending_writes").catch(() => 0),
        (db("utxo_pool")
          .where({ is_locked: false })
          .countDistinct("aircraft_icao as total")
          .first() as Promise<CountRow>).catch(() => ({ total: 0 })),
      ]);

      const lastChecked = row.last_checked_at ? new Date(row.last_checked_at) : null;
      const stale =
        lastChecked === null || Date.now() - lastChecked.getTime() > FUNDING_STALE_AFTER_MS;
      const balance = Number(row.balance_sats ?? 0);
      const burn = Number(row.burn_sats_per_hour ?? 0);
      const details = (row.details ?? {}) as Record<string, unknown>;
      const treasuryAddress =
        typeof details.treasuryAddress === "string" ? details.treasuryAddress : null;

      return {
        state: row.state,
        treasury_address: treasuryAddress,
        balance_sats: balance,
        utxo_count: row.utxo_count,
        burn_sats_per_hour: burn,
        runway_hours: burn > 0 ? balance / burn : null,
        state_since: row.state_since,
        last_checked_at: row.last_checked_at,
        next_poll_at: row.next_poll_at,
        consecutive_dry_polls: row.consecutive_dry_polls,
        pending_writes: pendingTotal,
        funded_aircraft: Number(dryAircraft?.total ?? 0),
        details: row.details,
        stale,
      };
    });

    return reply.send({
      success: true,
      data,
    });
  });

  app.get("/api/system/health", async (_request, reply) => {
    const db = getDb();
    let dbHealthy = false;
    let redisHealthy = false;

    try {
      await db.raw("SELECT 1");
      dbHealthy = true;
    } catch { /* db down */ }

    try {
      const redisClient = (app as any).redis;
      if (redisClient) {
        await redisClient.ping();
        redisHealthy = true;
      }
    } catch { /* redis down */ }

    const [utxoSummary, pendingTotal] = await Promise.all([
      db("utxo_pool")
        .select("aircraft_icao")
        .count("* as utxo_count")
        .sum("satoshis as balance")
        .where({ is_locked: false })
        .groupBy("aircraft_icao")
        .catch(() => []),
      getFastTableCount(db, "pending_writes").catch(() => 0),
    ]);

    const healthy = dbHealthy && redisHealthy;
    return reply.status(healthy ? 200 : 503).send({
      success: healthy,
      data: {
        status: healthy ? "healthy" : "degraded",
        uptime_ms: Date.now() - startTime,
        database: dbHealthy ? "connected" : "disconnected",
        redis: redisHealthy ? "connected" : "disconnected",
        pending_write_buffer: pendingTotal,
        utxo_pools: utxoSummary,
      },
    });
  });
}
