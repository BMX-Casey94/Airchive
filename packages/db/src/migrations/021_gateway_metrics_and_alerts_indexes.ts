import type { Knex } from "knex";

/**
 * `CREATE INDEX CONCURRENTLY` cannot run inside a transaction, and on
 * multi-gigabyte tables under live write traffic a blocking index build is
 * unacceptable.
 */
export const config = { transaction: false };

/**
 * Clears any invalid index left behind by an interrupted concurrent build so
 * re-running the migration always produces a valid index.
 */
async function createIndexConcurrently(
  knex: Knex,
  name: string,
  definition: string,
): Promise<void> {
  const invalid = await knex.raw(
    `select 1
       from pg_class c
       join pg_index i on i.indexrelid = c.oid
      where c.relname = ? and i.indisvalid = false`,
    [name],
  );

  if (invalid.rows.length > 0) {
    await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ??`, [name]);
  }

  await knex.raw(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ${definition}`);
}

/**
 * Indexes the hot gateway polling queries that previously fell back to
 * parallel sequential scans:
 *
 * - `tx_results("timestamp")`: serves `/api/metrics` daily totals (`WHERE
 *   "timestamp" >= todayEpoch`). Existing indexes lead with `aircraft_icao` or
 *   `status`, so an unfiltered time-range query scanned the entire table.
 * - `tx_results(created_at)`: serves `/api/metrics` rolling 60-second
 *   throughput (`WHERE created_at >= now() - interval '60 seconds'`).
 * - `alerts(created_at DESC)`: serves `/api/alerts` (`ORDER BY created_at DESC
 *   LIMIT N`) without sorting or scanning millions of historical rows.
 */
export async function up(knex: Knex): Promise<void> {
  await createIndexConcurrently(
    knex,
    "tx_results_timestamp_idx",
    `ON tx_results ("timestamp")`,
  );

  await createIndexConcurrently(
    knex,
    "tx_results_created_at_idx",
    `ON tx_results (created_at)`,
  );

  await createIndexConcurrently(
    knex,
    "alerts_created_at_idx",
    `ON alerts (created_at DESC)`,
  );

  // Keeps `coalescePendingTelemetryWrites` and `upsertPendingTelemetryWrite`
  // from scanning tens of millions of `preserved = true` rows during an outage.
  await createIndexConcurrently(
    knex,
    "pending_writes_unpreserved_icao_idx",
    `ON pending_writes (aircraft_icao, record_type, id DESC) WHERE preserved = false`,
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw("DROP INDEX CONCURRENTLY IF EXISTS pending_writes_unpreserved_icao_idx");
  await knex.raw("DROP INDEX CONCURRENTLY IF EXISTS alerts_created_at_idx");
  await knex.raw("DROP INDEX CONCURRENTLY IF EXISTS tx_results_created_at_idx");
  await knex.raw("DROP INDEX CONCURRENTLY IF EXISTS tx_results_timestamp_idx");
}
