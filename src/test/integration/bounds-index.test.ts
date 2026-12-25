import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import * as Config from '../../Config.ts'
import { MIGRATION_IDS } from '../../migrations.ts'
import { buildGetInBoundsQuery, type Repository } from '../../Repository.ts'
import getRepository from '../../RepositoryFactory.ts'
import { resetDatabase } from '../helpers/database.ts'

const DATABASE_NAME = 'openskimap_bounds_index_test'

interface PlanNode {
  'Node Type': string
  'Index Name'?: string
  Plans?: PlanNode[]
}

function createPool(database: string): Pool {
  return new Pool({
    host: Config.postgres.host,
    user: Config.postgres.user,
    password: Config.postgres.password,
    database,
    port: Config.postgres.port,
  })
}

function collectPlanNodes(root: PlanNode): PlanNode[] {
  const nodes: PlanNode[] = [root]
  if (root.Plans) {
    for (const child of root.Plans) {
      nodes.push(...collectPlanNodes(child))
    }
  }
  return nodes
}

describe('bounding box GiST index', () => {
  let repository: Repository
  let pool: Pool

  beforeAll(async () => {
    await resetDatabase(DATABASE_NAME)
    repository = await getRepository(DATABASE_NAME)
    pool = createPool(DATABASE_NAME)

    // Seed a multi-region dataset across North America, Europe, and East Asia
    // so PostgreSQL chooses the spatial index over a sequential scan.
    await pool.query(`
      WITH regions AS (
        SELECT i,
          CASE
            WHEN i <= 5000 THEN -125.0 + ((i * 7919) % 55000) / 1000.0
            WHEN i <= 11000 THEN 5.0 + ((i * 7919) % 12000) / 1000.0
            ELSE 136.0 + ((i * 7919) % 9000) / 1000.0
          END AS min_lon,
          CASE
            WHEN i <= 5000 THEN 35.0 + ((i * 6271) % 20000) / 1000.0
            WHEN i <= 11000 THEN 44.0 + ((i * 6271) % 4000) / 1000.0
            ELSE 35.0 + ((i * 6271) % 9000) / 1000.0
          END AS min_lat,
          (ARRAY['skiArea', 'lift', 'run', 'spot'])[(i % 4) + 1] AS ftype
        FROM generate_series(1, 15000) AS i
      )
      INSERT INTO features (id, type, searchable_text, geometry, properties, import_id, min_lon, min_lat, max_lon, max_lat)
      SELECT
        'seed-' || i,
        ftype,
        'seed feature ' || i,
        jsonb_build_object('type', 'Point', 'coordinates', jsonb_build_array(min_lon, min_lat)),
        jsonb_build_object('id', 'seed-' || i, 'type', ftype, 'name', 'Seed ' || i),
        gen_random_uuid(),
        min_lon,
        min_lat,
        min_lon + 0.01,
        min_lat + 0.01
      FROM regions
    `)

    // Insert edge-case features around an isolated test viewport (20.0, 50.0, 20.2, 50.2)
    await pool.query(
      `INSERT INTO features (id, type, searchable_text, geometry, properties, import_id, min_lon, min_lat, max_lon, max_lat)
       VALUES
         ('edge-point', 'spot', 'point inside', $1, $2, gen_random_uuid(), 20.1, 50.1, 20.1, 50.1),
         ('edge-touching', 'lift', 'touching boundary', $3, $4, gen_random_uuid(), 19.9, 50.05, 20.0, 50.15),
         ('edge-overlapping', 'run', 'overlapping box', $5, $6, gen_random_uuid(), 20.15, 50.15, 20.3, 50.3),
         ('edge-epsilon-outside', 'run', 'outside by 1e-7', $7, $8, gen_random_uuid(), 20.2000001, 50.1, 20.25, 50.15)`,
      [
        JSON.stringify({ type: 'Point', coordinates: [20.1, 50.1] }),
        JSON.stringify({ id: 'edge-point', type: 'spot', name: 'Point Inside' }),
        JSON.stringify({ type: 'LineString', coordinates: [[19.9, 50.05], [20.0, 50.15]] }),
        JSON.stringify({ id: 'edge-touching', type: 'lift', name: 'Touching Boundary' }),
        JSON.stringify({ type: 'LineString', coordinates: [[20.15, 50.15], [20.3, 50.3]] }),
        JSON.stringify({ id: 'edge-overlapping', type: 'run', name: 'Overlapping Box' }),
        JSON.stringify({ type: 'LineString', coordinates: [[20.2000001, 50.1], [20.25, 50.15]] }),
        JSON.stringify({ id: 'edge-epsilon-outside', type: 'run', name: 'Epsilon Outside' }),
      ]
    )

    await pool.query('ANALYZE features')
  })

  afterAll(async () => {
    await pool.end()
  })

  it('creates idx_features_bbox_gist using GiST and drops legacy idx_features_bbox on startup', async () => {
    // Simulate a legacy database that still has the old B-tree index and has not run the GiST index migration.
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_features_bbox
      ON features (min_lon, max_lon, min_lat, max_lat)
    `)
    await pool.query(
      'DELETE FROM schema_migrations WHERE id = $1',
      [MIGRATION_IDS.FEATURES_BBOX_GIST_INDEX]
    )

    // Re-running startup initialization should drop the legacy B-tree index and keep the GiST index.
    await getRepository(DATABASE_NAME)

    const indexes = await pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
       FROM pg_indexes
       WHERE tablename = 'features'
         AND indexname IN ('idx_features_bbox', 'idx_features_bbox_gist')`
    )

    expect(indexes.rows.map((row) => row.indexname)).toEqual(['idx_features_bbox_gist'])
    expect(indexes.rows[0].indexdef).toContain('USING gist')
  })

  it('uses idx_features_bbox_gist for European and East Asian getInBounds queries', async () => {
    const viewports: Array<{ name: string; bbox: [number, number, number, number]; types?: string[] }> = [
      { name: 'Europe', bbox: [9.8, 46.8, 10.0, 46.9] },
      { name: 'East Asia', bbox: [139.8, 36.8, 140.0, 36.9] },
      { name: 'Europe type-filtered', bbox: [9.8, 46.8, 10.0, 46.9], types: ['lift', 'run'] },
    ]

    for (const viewport of viewports) {
      const query = buildGetInBoundsQuery(...viewport.bbox, viewport.types)
      const explain = await pool.query(`EXPLAIN (FORMAT JSON) ${query.text}`, query.values)
      const planRoot = explain.rows[0]['QUERY PLAN'][0].Plan as PlanNode
      const nodes = collectPlanNodes(planRoot)

      const usesGistIndex = nodes.some(
        (node) =>
          (node['Node Type'] === 'Index Scan' || node['Node Type'] === 'Bitmap Index Scan') &&
          node['Index Name'] === 'idx_features_bbox_gist'
      )
      const usesSeqScan = nodes.some((node) => node['Node Type'] === 'Seq Scan')

      expect(usesGistIndex, `Expected ${viewport.name} query to use idx_features_bbox_gist`).toBe(true)
      expect(usesSeqScan, `Expected ${viewport.name} query not to use Seq Scan`).toBe(false)
    }
  })

  it('preserves exact boundary, single-point, epsilon-exclusion, empty, and type-filtered matches', async () => {
    const allInBox = await repository.getInBounds(20.0, 50.0, 20.2, 50.2)
    const ids = allInBox.map((f) => f.properties.id).sort()
    expect(ids).toEqual(['edge-overlapping', 'edge-point', 'edge-touching'])

    const filtered = await repository.getInBounds(20.0, 50.0, 20.2, 50.2, ['lift', 'run'])
    expect(filtered.map((f) => f.properties.id).sort()).toEqual(['edge-overlapping', 'edge-touching'])

    const empty = await repository.getInBounds(-10.0, -10.0, -9.9, -9.9)
    expect(empty).toEqual([])
  })
})
