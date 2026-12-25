import { Pool } from 'pg'
import { describe, expect, it } from 'vitest'

import * as Config from '../../Config.ts'
import { MIGRATIONS, runMigrations, type Migration } from '../../migrations.ts'
import getRepository from '../../RepositoryFactory.ts'
import { resetDatabase } from '../helpers/database.ts'

const FRESH_DB = 'openskimap_migrations_fresh_test'
const STEADY_STATE_DB = 'openskimap_migrations_steady_test'
const CONCURRENT_DB = 'openskimap_migrations_concurrent_test'
const SERIALIZE_DB = 'openskimap_migrations_serialize_test'
const FAILURE_DB = 'openskimap_migrations_failure_test'
const LEGACY_DB = 'openskimap_migrations_legacy_test'

function createPool(database: string): Pool {
  return new Pool({
    host: Config.postgres.host,
    user: Config.postgres.user,
    password: Config.postgres.password,
    database,
    port: Config.postgres.port,
  })
}

async function captureQueriesDuring<T>(fn: () => Promise<T>): Promise<{
  result: T
  queries: string[]
}> {
  const queries: string[] = []
  const origPoolQuery = Pool.prototype.query
  const origPoolConnect = Pool.prototype.connect

  const record = (sql: unknown) => {
    const text = typeof sql === 'string' ? sql : (sql as { text?: string })?.text ?? ''
    queries.push(text.trim())
  }

  Pool.prototype.query = function (this: Pool, ...args: unknown[]) {
    record(args[0])
    return (origPoolQuery as (...a: unknown[]) => unknown).apply(this, args)
  } as Pool['query']

  const wrappedClients = new WeakSet<object>()
  Pool.prototype.connect = function (this: Pool, ...args: unknown[]) {
    if (typeof args[0] === 'function') {
      return (origPoolConnect as (...a: unknown[]) => unknown).apply(this, args)
    }
    return (origPoolConnect as (...a: unknown[]) => Promise<any>)
      .apply(this, args)
      .then((client) => {
        if (!wrappedClients.has(client)) {
          wrappedClients.add(client)
          const origClientQuery = client.query.bind(client)
          client.query = ((...qArgs: unknown[]) => {
            record(qArgs[0])
            return origClientQuery(...qArgs)
          }) as typeof client.query
        }
        return client
      })
  } as Pool['connect']

  try {
    const result = await fn()
    return { result, queries }
  } finally {
    Pool.prototype.query = origPoolQuery
    Pool.prototype.connect = origPoolConnect
  }
}

describe('schema migrations', () => {
  it('initializes all tables, constraints, indexes, and schema_migrations records on a fresh database', async () => {
    await resetDatabase(FRESH_DB)
    await getRepository(FRESH_DB)

    const pool = createPool(FRESH_DB)
    try {
      const applied = await pool.query<{ id: string; applied_at: Date }>(
        'SELECT id, applied_at FROM schema_migrations ORDER BY id'
      )
      expect(applied.rows.map((row) => row.id)).toEqual(
        MIGRATIONS.map((migration) => migration.id)
      )
      for (const row of applied.rows) {
        expect(row.applied_at).toBeInstanceOf(Date)
      }

      const tables = await pool.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
      )
      expect(tables.rows.map((row) => row.tablename)).toEqual([
        'feature_sources',
        'features',
        'locations',
        'schema_migrations',
      ])

      const indexes = await pool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname`
      )
      expect(indexes.rows.map((row) => row.indexname)).toEqual([
        'feature_sources_pkey',
        'features_pkey',
        'idx_feature_sources_lookup',
        'idx_features_bbox_gist',
        'idx_features_import_id',
        'idx_features_name',
        'idx_features_properties_sources',
        'idx_features_searchable_text_trgm',
        'idx_features_searchable_text_ts',
        'idx_features_type',
        'idx_locations_import_id',
        'idx_locations_searchable_text_ts',
        'idx_locations_type',
        'locations_pkey',
        'schema_migrations_pkey',
      ])

      const typeCheck = await pool.query<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated
         FROM pg_constraint
         WHERE conrelid = 'features'::regclass
           AND conname = 'features_type_check'`
      )
      expect(typeCheck.rows).toEqual([
        { conname: 'features_type_check', convalidated: true },
      ])
    } finally {
      await pool.end()
    }
  })

  it('runs only the schema_migrations check with zero DDL or features queries on a second startup', async () => {
    await resetDatabase(STEADY_STATE_DB)
    await getRepository(STEADY_STATE_DB)

    const { queries } = await captureQueriesDuring(() => getRepository(STEADY_STATE_DB))

    expect(queries).toEqual(['SELECT id FROM schema_migrations'])

    for (const sql of queries) {
      expect(sql).not.toMatch(/\b(ALTER|CREATE|DROP|UPDATE|INSERT|DELETE)\b/i)
      expect(sql).not.toMatch(/\bfeatures\b/i)
    }
  })

  it('serializes concurrent getRepository calls on an unmigrated database without deadlocks or duplicate errors', async () => {
    await resetDatabase(CONCURRENT_DB)

    const results = await Promise.all([
      getRepository(CONCURRENT_DB),
      getRepository(CONCURRENT_DB),
      getRepository(CONCURRENT_DB),
    ])

    expect(results).toHaveLength(3)

    const pool = createPool(CONCURRENT_DB)
    try {
      const applied = await pool.query<{ id: string }>(
        'SELECT id FROM schema_migrations ORDER BY id'
      )
      expect(applied.rows.map((row) => row.id)).toEqual(
        MIGRATIONS.map((migration) => migration.id)
      )
    } finally {
      await pool.end()
    }
  })

  it('executes a pending migration only once when concurrent callers race under the advisory lock', async () => {
    await resetDatabase(SERIALIZE_DB)
    const poolA = createPool(SERIALIZE_DB)
    const poolB = createPool(SERIALIZE_DB)

    let executions = 0
    const slowMigration: Migration = {
      id: '900_slow_concurrent_test',
      async up(client) {
        executions++
        await client.query('SELECT pg_sleep(0.15)')
        await client.query('CREATE TABLE concurrent_check (id INT PRIMARY KEY)')
      },
    }

    try {
      await Promise.all([
        runMigrations(poolA, [slowMigration]),
        runMigrations(poolB, [slowMigration]),
      ])

      expect(executions).toBe(1)

      const applied = await poolA.query<{ id: string }>(
        'SELECT id FROM schema_migrations'
      )
      expect(applied.rows.map((row) => row.id)).toEqual(['900_slow_concurrent_test'])
    } finally {
      await poolA.end()
      await poolB.end()
    }
  })

  it('does not record a failed migration and releases the advisory lock for subsequent attempts', async () => {
    await resetDatabase(FAILURE_DB)
    const pool = createPool(FAILURE_DB)

    let shouldFail = true
    const flakyMigration: Migration = {
      id: '901_flaky_migration',
      async up(client) {
        await client.query('CREATE TABLE rollback_check (id INT PRIMARY KEY)')
        if (shouldFail) {
          throw new Error('simulated migration failure')
        }
      },
    }

    try {
      await expect(runMigrations(pool, [flakyMigration])).rejects.toThrow(
        'simulated migration failure'
      )

      const appliedAfterFailure = await pool.query<{ id: string }>(
        'SELECT id FROM schema_migrations'
      )
      expect(appliedAfterFailure.rows).toEqual([])

      // Transactional rollback should have undone the table creation.
      const tableExists = await pool.query<{ exists: boolean }>(
        `SELECT to_regclass('public.rollback_check') IS NOT NULL AS exists`
      )
      expect(tableExists.rows[0].exists).toBe(false)

      // Subsequent attempt on a separate connection succeeds, proving the advisory lock was released.
      shouldFail = false
      const pool2 = createPool(FAILURE_DB)
      try {
        await runMigrations(pool2, [flakyMigration])
        const appliedAfterRetry = await pool2.query<{ id: string }>(
          'SELECT id FROM schema_migrations'
        )
        expect(appliedAfterRetry.rows.map((row) => row.id)).toEqual(['901_flaky_migration'])
      } finally {
        await pool2.end()
      }
    } finally {
      await pool.end()
    }
  })

  it('upgrades an existing legacy database without schema_migrations idempotently', async () => {
    await resetDatabase(LEGACY_DB)
    await getRepository(LEGACY_DB)

    // Drop schema_migrations to simulate an existing production database before migration tracking existed.
    const pool = createPool(LEGACY_DB)
    try {
      await pool.query('DROP TABLE schema_migrations')

      await getRepository(LEGACY_DB)

      const applied = await pool.query<{ id: string }>(
        'SELECT id FROM schema_migrations ORDER BY id'
      )
      expect(applied.rows.map((row) => row.id)).toEqual(
        MIGRATIONS.map((migration) => migration.id)
      )

      // Subsequent startup is now on the fast path.
      const { queries } = await captureQueriesDuring(() => getRepository(LEGACY_DB))
      expect(queries).toEqual(['SELECT id FROM schema_migrations'])
    } finally {
      await pool.end()
    }
  })
})
