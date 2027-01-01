import { Pool } from 'pg'
import { describe, expect, it } from 'vitest'

import * as Config from '../../Config.ts'
import getRepository from '../../RepositoryFactory.ts'
import { resetDatabase } from '../helpers/database.ts'

const DATABASE_NAME = 'openskimap_name_lower_backfill_test'

function createPool(database: string): Pool {
  return new Pool({
    host: Config.postgres.host,
    user: Config.postgres.user,
    password: Config.postgres.password,
    database,
    port: Config.postgres.port,
  })
}

describe('name_lower backfill migration', () => {
  it('adds name_lower if missing and backfills accented, empty, and null names idempotently', async () => {
    await resetDatabase(DATABASE_NAME)

    // First startup creates the schema.
    await getRepository(DATABASE_NAME)

    // Simulate a database created before name_lower existed.
    const setupPool = createPool(DATABASE_NAME)
    try {
      await setupPool.query('ALTER TABLE features DROP COLUMN name_lower')

      await setupPool.query(
        `INSERT INTO features (id, type, searchable_text, properties, import_id)
         VALUES
           ('accented-feature', 'skiArea', 'Grün-Pröller', $1, gen_random_uuid()),
           ('empty-name-feature', 'run', 'empty', $2, gen_random_uuid()),
           ('missing-name-feature', 'run', 'unnamed', $3, gen_random_uuid()),
           ('null-name-feature', 'lift', 'null name', $4, gen_random_uuid())`,
        [
          JSON.stringify({ id: 'accented-feature', type: 'skiArea', name: 'Grün-Pröller' }),
          JSON.stringify({ id: 'empty-name-feature', type: 'run', name: '' }),
          JSON.stringify({ id: 'missing-name-feature', type: 'run' }),
          JSON.stringify({ id: 'null-name-feature', type: 'lift', name: null }),
        ]
      )
    } finally {
      await setupPool.end()
    }

    // Re-initializing the repository adds name_lower and backfills existing rows.
    await getRepository(DATABASE_NAME)

    const verifyPool = createPool(DATABASE_NAME)
    try {
      const result = await verifyPool.query<{ id: string; name_lower: string | null }>(
        `SELECT id, name_lower
         FROM features
         WHERE id = ANY($1::varchar[])
         ORDER BY id`,
        [[
          'accented-feature',
          'empty-name-feature',
          'missing-name-feature',
          'null-name-feature',
        ]]
      )

      expect(result.rows).toEqual([
        { id: 'accented-feature', name_lower: 'grun-proller' },
        { id: 'empty-name-feature', name_lower: '' },
        { id: 'missing-name-feature', name_lower: null },
        { id: 'null-name-feature', name_lower: null },
      ])

      // Running startup initialization again should be idempotent and leave all rows unchanged.
      await getRepository(DATABASE_NAME)

      const secondResult = await verifyPool.query<{ id: string; name_lower: string | null }>(
        `SELECT id, name_lower
         FROM features
         WHERE id = ANY($1::varchar[])
         ORDER BY id`,
        [[
          'accented-feature',
          'empty-name-feature',
          'missing-name-feature',
          'null-name-feature',
        ]]
      )

      expect(secondResult.rows).toEqual(result.rows)
    } finally {
      await verifyPool.end()
    }
  })
})
