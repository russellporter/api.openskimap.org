import type * as GeoJSON from "geojson"
import type { Pool, PoolClient } from "pg"

import { computeBounds } from "./geometry.ts"

export interface Migration {
  id: string
  /**
   * When true (default), the migration and its `schema_migrations` record are
   * committed together in a single transaction. Set to false for migrations
   * that must commit statements independently (e.g. `ADD CONSTRAINT ... NOT VALID`
   * followed by `VALIDATE CONSTRAINT`, or `CREATE INDEX CONCURRENTLY`) so
   * short-lived `ACCESS EXCLUSIVE` locks are not held across validation scans.
   */
  transactional?: boolean
  up: (client: PoolClient) => Promise<void>
}

// Deterministic 2x32-bit advisory lock key for api.openskimap.org schema migrations.
const MIGRATION_LOCK_CLASS_ID = 0x6f736d // "osm"
const MIGRATION_LOCK_OBJ_ID = 0x6d696772 // "migr"

export const MIGRATION_IDS = {
  INITIAL_FEATURES_SCHEMA: "001_initial_features_schema",
  FEATURES_TYPE_CONSTRAINT: "002_features_type_constraint",
  FEATURES_SEARCH_RANK_AND_BBOX_COLUMNS: "003_features_search_rank_and_bbox_columns",
  BACKFILL_SEARCHABLE_TEXT_TS: "004_backfill_searchable_text_ts",
  FEATURES_INDEXES: "005_features_indexes",
  FEATURES_BBOX_GIST_INDEX: "006_features_bbox_gist_index",
  FEATURE_SOURCES_TABLE_AND_BACKFILL: "007_feature_sources_table_and_backfill",
  BACKFILL_FEATURES_BOUNDS: "008_backfill_features_bounds",
  LOCATIONS_SCHEMA: "009_locations_schema",
} as const

/**
 * Ordered, versioned schema migrations.
 *
 * Guidelines for future migrations:
 * - Never edit an already-shipped migration; append a new versioned entry instead.
 * - Keep migrations backward-compatible with the currently running API container
 *   during zero-downtime rollouts.
 * - For new CHECK or FOREIGN KEY constraints on live tables, use lock-safe
 *   PostgreSQL patterns: set `transactional: false`, add the constraint with
 *   `NOT VALID` (brief metadata-only ACCESS EXCLUSIVE lock), and then run
 *   `ALTER TABLE ... VALIDATE CONSTRAINT ...` in a separate statement
 *   (SHARE UPDATE EXCLUSIVE lock, which does not block reads or writes).
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    id: MIGRATION_IDS.INITIAL_FEATURES_SCHEMA,
    async up(client) {
      await client.query("CREATE EXTENSION IF NOT EXISTS pg_trgm")
      await client.query("CREATE EXTENSION IF NOT EXISTS unaccent")

      await client.query(`
        CREATE TABLE IF NOT EXISTS features (
          id VARCHAR(255) PRIMARY KEY,
          type VARCHAR(20) NOT NULL CHECK (type IN ('skiArea', 'lift', 'run', 'spot')),
          searchable_text TEXT NOT NULL,
          searchable_text_ts tsvector,
          -- Geometry is optional for non-geographic records.
          geometry JSONB,
          properties JSONB NOT NULL,
          rank DECIMAL NOT NULL DEFAULT 0,
          import_id UUID NOT NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        )
      `)
    },
  },
  {
    id: MIGRATION_IDS.FEATURES_TYPE_CONSTRAINT,
    // Non-transactional so ADD CONSTRAINT ... NOT VALID releases its ACCESS EXCLUSIVE
    // lock before VALIDATE CONSTRAINT scans under SHARE UPDATE EXCLUSIVE.
    transactional: false,
    async up(client) {
      await client.query(
        "DELETE FROM features WHERE type NOT IN ('skiArea', 'lift', 'run', 'spot')"
      )
      await client.query(
        "ALTER TABLE features DROP CONSTRAINT IF EXISTS features_type_check"
      )
      await client.query(`
        ALTER TABLE features
        ADD CONSTRAINT features_type_check
        CHECK (type IN ('skiArea', 'lift', 'run', 'spot')) NOT VALID
      `)
      await client.query(
        "ALTER TABLE features VALIDATE CONSTRAINT features_type_check"
      )
    },
  },
  {
    id: MIGRATION_IDS.FEATURES_SEARCH_RANK_AND_BBOX_COLUMNS,
    async up(client) {
      await client.query(`
        ALTER TABLE features
        ADD COLUMN IF NOT EXISTS searchable_text_ts tsvector
      `)
      await client.query(`
        ALTER TABLE features
        ADD COLUMN IF NOT EXISTS rank DECIMAL NOT NULL DEFAULT 0
      `)
      await client.query(`
        ALTER TABLE features
        ADD COLUMN IF NOT EXISTS min_lon DOUBLE PRECISION,
        ADD COLUMN IF NOT EXISTS min_lat DOUBLE PRECISION,
        ADD COLUMN IF NOT EXISTS max_lon DOUBLE PRECISION,
        ADD COLUMN IF NOT EXISTS max_lat DOUBLE PRECISION
      `)
    },
  },
  {
    id: MIGRATION_IDS.BACKFILL_SEARCHABLE_TEXT_TS,
    async up(client) {
      await client.query(`
        UPDATE features
        SET searchable_text_ts = to_tsvector('simple', searchable_text)
        WHERE searchable_text_ts IS NULL
      `)
    },
  },
  {
    id: MIGRATION_IDS.FEATURES_INDEXES,
    async up(client) {
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_features_type ON features(type)
      `)
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_features_import_id ON features(import_id)
      `)
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_features_searchable_text_trgm
        ON features USING GIN(searchable_text gin_trgm_ops)
      `)
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_features_name
        ON features((properties->>'name'))
      `)
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_features_searchable_text_ts
        ON features USING GIN(searchable_text_ts)
      `)
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_features_properties_sources
        ON features USING GIN((properties->'sources') jsonb_path_ops)
      `)
    },
  },
  {
    id: MIGRATION_IDS.FEATURES_BBOX_GIST_INDEX,
    async up(client) {
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_features_bbox_gist
        ON features USING GIST (box(point(min_lon, min_lat), point(max_lon, max_lat)))
        WHERE min_lon IS NOT NULL
          AND min_lat IS NOT NULL
          AND max_lon IS NOT NULL
          AND max_lat IS NOT NULL
      `)
      await client.query(`
        DROP INDEX IF EXISTS idx_features_bbox
      `)
    },
  },
  {
    id: MIGRATION_IDS.FEATURE_SOURCES_TABLE_AND_BACKFILL,
    async up(client) {
      await client.query(`
        CREATE TABLE IF NOT EXISTS feature_sources (
          feature_id VARCHAR(255) NOT NULL,
          source_type VARCHAR(50) NOT NULL,
          source_id TEXT NOT NULL,
          PRIMARY KEY (feature_id, source_type, source_id),
          FOREIGN KEY (feature_id) REFERENCES features(id) ON DELETE CASCADE
        )
      `)
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_feature_sources_lookup
        ON feature_sources(source_type, source_id)
      `)
      await client.query(`
        INSERT INTO feature_sources (feature_id, source_type, source_id)
        SELECT
          id AS feature_id,
          src->>'type' AS source_type,
          src->>'id' AS source_id
        FROM features, jsonb_array_elements(properties->'sources') AS src
        WHERE src->>'type' IS NOT NULL
          AND src->>'id' IS NOT NULL
        ON CONFLICT (feature_id, source_type, source_id) DO NOTHING
      `)
    },
  },
  {
    id: MIGRATION_IDS.BACKFILL_FEATURES_BOUNDS,
    async up(client) {
      await backfillBounds(client)
    },
  },
  {
    id: MIGRATION_IDS.LOCATIONS_SCHEMA,
    async up(client) {
      await client.query(`
        CREATE TABLE IF NOT EXISTS locations (
          id VARCHAR(255) PRIMARY KEY,
          type VARCHAR(20) NOT NULL CHECK (type IN ('peak', 'city', 'town', 'village')),
          name TEXT NOT NULL,
          name_lower TEXT NOT NULL,
          alt_names_lower TEXT[] NOT NULL DEFAULT '{}',
          searchable_text_ts tsvector NOT NULL,
          lon DOUBLE PRECISION NOT NULL,
          lat DOUBLE PRECISION NOT NULL,
          elevation DOUBLE PRECISION,
          prominence DOUBLE PRECISION,
          population INTEGER,
          country TEXT,
          country_code VARCHAR(10),
          region TEXT,
          region_code VARCHAR(20),
          rank REAL NOT NULL DEFAULT 0,
          import_id UUID NOT NULL
        )
      `)
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_locations_searchable_text_ts
        ON locations USING GIN(searchable_text_ts)
      `)
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_locations_type ON locations(type)
      `)
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_locations_import_id ON locations(import_id)
      `)
    },
  },
]

function isUndefinedTableError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "42P01"
  )
}

async function getAppliedMigrations(
  queryable: Pick<Pool, "query"> | Pick<PoolClient, "query">
): Promise<Set<string> | null> {
  try {
    const result = await queryable.query<{ id: string }>(
      "SELECT id FROM schema_migrations"
    )
    return new Set(result.rows.map((row) => row.id))
  } catch (error: unknown) {
    if (isUndefinedTableError(error)) {
      return null
    }
    throw error
  }
}

function hasPendingMigrations(
  applied: Set<string> | null,
  migrations: readonly Migration[]
): boolean {
  if (applied === null) {
    return true
  }
  return migrations.some((migration) => !applied.has(migration.id))
}

/**
 * Ensures all versioned schema migrations have been applied.
 *
 * Fast path: performs a single read-only check against `schema_migrations` and
 * returns immediately with no locks or table scans when the database is up to date.
 *
 * Slow path: acquires a session-level PostgreSQL advisory lock on a dedicated
 * client, re-reads `schema_migrations` to prevent duplicate execution across
 * concurrent processes, applies any pending migrations in order, and always
 * releases the advisory lock in a `finally` block.
 */
export async function runMigrations(
  pool: Pool,
  migrations: readonly Migration[] = MIGRATIONS
): Promise<void> {
  const initialApplied = await getAppliedMigrations(pool)
  if (!hasPendingMigrations(initialApplied, migrations)) {
    return
  }

  const client = await pool.connect()
  let lockAcquired = false
  let releaseWithError = false

  try {
    await client.query("SELECT pg_advisory_lock($1, $2)", [
      MIGRATION_LOCK_CLASS_ID,
      MIGRATION_LOCK_OBJ_ID,
    ])
    lockAcquired = true

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
      )
    `)

    const appliedAfterLock = (await getAppliedMigrations(client)) ?? new Set<string>()

    for (const migration of migrations) {
      if (appliedAfterLock.has(migration.id)) {
        continue
      }

      if (migration.transactional === false) {
        await migration.up(client)
        await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [
          migration.id,
        ])
      } else {
        await client.query("BEGIN")
        try {
          await migration.up(client)
          await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [
            migration.id,
          ])
          await client.query("COMMIT")
        } catch (error) {
          try {
            await client.query("ROLLBACK")
          } catch (rollbackError) {
            releaseWithError = true
            console.error("Failed to rollback failed migration", rollbackError)
          }
          throw error
        }
      }
    }
  } finally {
    if (lockAcquired) {
      try {
        await client.query("SELECT pg_advisory_unlock($1, $2)", [
          MIGRATION_LOCK_CLASS_ID,
          MIGRATION_LOCK_OBJ_ID,
        ])
      } catch (unlockError) {
        releaseWithError = true
        console.error("Failed to release migration advisory lock", unlockError)
      }
    }
    client.release(releaseWithError)
  }
}

/** Computes and stores bounding box columns for rows that don't have them yet. */
async function backfillBounds(client: PoolClient): Promise<void> {
  const result = await client.query(
    "SELECT id, geometry FROM features WHERE min_lon IS NULL AND geometry IS NOT NULL"
  )
  if (result.rows.length === 0) {
    return
  }

  console.log(
    `Backfilling bounding boxes for ${result.rows.length} features...`
  )

  const CHUNK_SIZE = 500
  for (let start = 0; start < result.rows.length; start += CHUNK_SIZE) {
    const ids: string[] = []
    const minLons: number[] = []
    const minLats: number[] = []
    const maxLons: number[] = []
    const maxLats: number[] = []

    for (const row of result.rows.slice(start, start + CHUNK_SIZE)) {
      const bounds = computeBounds(row.geometry as GeoJSON.Geometry | null)
      if (!bounds) {
        continue
      }
      ids.push(row.id)
      minLons.push(bounds.minLon)
      minLats.push(bounds.minLat)
      maxLons.push(bounds.maxLon)
      maxLats.push(bounds.maxLat)
    }

    if (ids.length === 0) {
      continue
    }

    await client.query(
      `UPDATE features AS f
       SET min_lon = v.min_lon,
           min_lat = v.min_lat,
           max_lon = v.max_lon,
           max_lat = v.max_lat
       FROM (
         SELECT unnest($1::varchar[]) AS id,
                unnest($2::float8[]) AS min_lon,
                unnest($3::float8[]) AS min_lat,
                unnest($4::float8[]) AS max_lon,
                unnest($5::float8[]) AS max_lat
       ) AS v
       WHERE f.id = v.id`,
      [ids, minLons, minLats, maxLons, maxLats]
    )
  }

  console.log("Bounding box backfill complete")
}
