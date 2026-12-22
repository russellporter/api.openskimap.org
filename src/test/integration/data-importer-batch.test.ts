import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { afterAll, describe, expect, it } from 'vitest'

import * as Config from '../../Config.ts'
import { DataImporter, DEFAULT_BATCH_SIZE } from '../../DataImporter.ts'
import { readGeoJSONFeatures } from '../../GeoJSONReader.ts'
import { Repository } from '../../Repository.ts'
import getRepository from '../../RepositoryFactory.ts'
import type { Feature } from '../../types.ts'
import { resetDatabase } from '../helpers/database.ts'

const BATCH_DB_A = 'openskimap_batch_parity_a'
const BATCH_DB_B = 'openskimap_batch_parity_b'
const ATOMICITY_DB = 'openskimap_batch_atomicity'
const ROLLBACK_DB = 'openskimap_batch_rollback'
const REGRESSION_DB = 'openskimap_batch_regression'

const FIXTURE_FILES = [
  'src/test/fixtures/ski_areas_test.geojson',
  'src/test/fixtures/lifts_test.geojson',
  'src/test/fixtures/runs_test.geojson',
]

function createPool(database: string): Pool {
  return new Pool({
    host: Config.postgres.host,
    user: Config.postgres.user,
    password: Config.postgres.password,
    database,
    port: Config.postgres.port,
    max: 10,
  })
}

function instrumentPoolQueryCounter(pool: Pool) {
  let dmlQueries = 0
  let totalQueries = 0
  const executedSql: string[] = []

  const record = (sql: unknown) => {
    const text = typeof sql === 'string' ? sql : (sql as { text?: string })?.text ?? ''
    const trimmed = text.trim().toUpperCase()
    totalQueries++
    executedSql.push(text)
    if (
      !trimmed.startsWith('BEGIN') &&
      !trimmed.startsWith('COMMIT') &&
      !trimmed.startsWith('ROLLBACK')
    ) {
      dmlQueries++
    }
  }

  const origPoolQuery = pool.query.bind(pool)
  pool.query = ((...args: unknown[]) => {
    record(args[0])
    return (origPoolQuery as (...a: unknown[]) => unknown)(...args)
  }) as Pool['query']

  const wrappedClients = new WeakSet<object>()
  const origConnect = pool.connect.bind(pool)
  pool.connect = ((...args: unknown[]) => {
    if (typeof args[0] === 'function') {
      return (origConnect as (...a: unknown[]) => unknown)(...args)
    }
    return (origConnect as (...a: unknown[]) => Promise<any>)(...args).then((client) => {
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
  }) as Pool['connect']

  return {
    get dmlQueries() {
      return dmlQueries
    },
    get totalQueries() {
      return totalQueries
    },
    get executedSql() {
      return executedSql
    },
    reset() {
      dmlQueries = 0
      totalQueries = 0
      executedSql.length = 0
    },
  }
}

function makeEdgeCaseFeatures(): Feature[] {
  return [
    {
      type: 'Feature',
      geometry: null as unknown as Feature['geometry'],
      properties: {
        type: 'skiArea',
        id: 'edge-null-geom',
        name: 'Zürs Null Geometry Area',
        status: 'operating',
        activities: ['downhill'],
        sources: [{ type: 'skimap.org', id: 99001 }],
        places: [{ localized: { en: { locality: 'Zürs' } } }],
      },
    } as unknown as Feature,
    {
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: [11.1, 47.45],
      },
      properties: {
        type: 'skiArea',
        id: 'edge-empty-sources',
        name: 'Empty Sources Area',
        status: 'operating',
        activities: ['downhill'],
        sources: [],
        places: [],
      },
    } as unknown as Feature,
    {
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: [11.15, 47.46],
      },
      properties: {
        type: 'spot',
        id: 'edge-missing-sources',
        name: 'Missing Sources Spot',
      },
    } as unknown as Feature,
    {
      type: 'Feature',
      geometry: {
        type: 'LineString',
        coordinates: [
          [11.05, 47.42, 1000],
          [11.06, 47.43, 1400],
        ],
      },
      properties: {
        type: 'lift',
        id: 'edge-duplicate-sources',
        name: 'Duplicate Sources Lift',
        liftType: 'chair_lift',
        status: 'operating',
        sources: [
          { type: 'openstreetmap', id: 'way/77777' },
          { type: 'openstreetmap', id: 'way/77777' },
          { type: 'skimap.org', id: 17721 },
          { type: 'skimap.org', id: '17721' },
        ],
        places: [],
        skiAreas: [],
      },
    } as unknown as Feature,
    {
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: [11.2, 47.48],
      },
      properties: {
        type: 'skiArea',
        id: 'edge-dup-id',
        name: 'Old Duplicate Version',
        status: 'operating',
        activities: ['downhill'],
        sources: [{ type: 'openstreetmap', id: 'way/old-dup' }],
        places: [],
      },
    } as unknown as Feature,
    {
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: [11.25, 47.49],
      },
      properties: {
        type: 'skiArea',
        id: 'edge-dup-id',
        name: 'Grün-Pröller Winning Version',
        status: 'operating',
        activities: ['downhill'],
        sources: [{ type: 'openstreetmap', id: 'way/new-dup' }],
        places: [{ localized: { en: { locality: 'München' } } }],
      },
    } as unknown as Feature,
  ]
}

describe('DataImporter and Repository.upsertBatch', () => {
  const tempDirs: string[] = []

  afterAll(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('validates batchSize in DataImporter constructor and exposes default 500', () => {
    const dummyRepo = {} as Repository
    expect(DEFAULT_BATCH_SIZE).toBe(500)
    expect(() => new DataImporter(dummyRepo, 0)).toThrow(RangeError)
    expect(() => new DataImporter(dummyRepo, -5)).toThrow(RangeError)
    expect(() => new DataImporter(dummyRepo, 1.5)).toThrow(RangeError)
  })

  it('produces identical features and feature_sources rows compared to single-feature batches', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'openskimap-batch-parity-'))
    tempDirs.push(tempDir)
    const edgeCaseFile = join(tempDir, 'edge_cases.geojson')
    writeFileSync(
      edgeCaseFile,
      JSON.stringify({
        type: 'FeatureCollection',
        features: makeEdgeCaseFeatures(),
      })
    )

    const allFiles = [...FIXTURE_FILES, edgeCaseFile]
    const importID = randomUUID()

    await resetDatabase(BATCH_DB_A)
    await resetDatabase(BATCH_DB_B)

    const repoA = await getRepository(BATCH_DB_A)
    const repoB = await getRepository(BATCH_DB_B)

    // Batch size of 10 exercises multiple batches while keeping the 2 duplicate IDs
    // in the same batch (since they are adjacent in edge_cases.geojson).
    const importer = new DataImporter(repoA, 10)
    await importer.import(allFiles, importID)

    for (const file of allFiles) {
      for await (const feature of readGeoJSONFeatures(file)) {
        await repoB.upsertBatch([feature], importID)
      }
    }

    const poolA = createPool(BATCH_DB_A)
    const poolB = createPool(BATCH_DB_B)
    try {
      const featureQuery = `
        SELECT id, type, searchable_text, searchable_text_ts::text, geometry, properties,
               rank, import_id, min_lon, min_lat, max_lon, max_lat
        FROM features
        ORDER BY id
      `
      const sourceQuery = `
        SELECT feature_id, source_type, source_id
        FROM feature_sources
        ORDER BY feature_id, source_type, source_id
      `

      const [featuresA, featuresB, sourcesA, sourcesB] = await Promise.all([
        poolA.query(featureQuery),
        poolB.query(featureQuery),
        poolA.query(sourceQuery),
        poolB.query(sourceQuery),
      ])

      expect(featuresA.rows.length).toBeGreaterThan(0)
      expect(featuresA.rows).toEqual(featuresB.rows)
      expect(sourcesA.rows).toEqual(sourcesB.rows)

      // Verify specific edge cases in the stored rows
      const nullGeomRow = featuresA.rows.find((r) => r.id === 'edge-null-geom')
      expect(nullGeomRow).toBeDefined()
      expect(nullGeomRow.geometry).toBeNull()
      expect(nullGeomRow.min_lon).toBeNull()
      expect(nullGeomRow.min_lat).toBeNull()
      expect(nullGeomRow.max_lon).toBeNull()
      expect(nullGeomRow.max_lat).toBeNull()

      const dupRow = featuresA.rows.find((r) => r.id === 'edge-dup-id')
      expect(dupRow.properties.name).toBe('Grün-Pröller Winning Version')
      expect(dupRow.searchable_text).toBe('Grun-Proller Winning Version Munchen')

      const dupSources = sourcesA.rows.filter((r) => r.feature_id === 'edge-dup-id')
      expect(dupSources).toEqual([
        { feature_id: 'edge-dup-id', source_type: 'openstreetmap', source_id: 'way/new-dup' },
      ])

      const dedupSources = sourcesA.rows.filter(
        (r) => r.feature_id === 'edge-duplicate-sources'
      )
      expect(dedupSources).toEqual([
        { feature_id: 'edge-duplicate-sources', source_type: 'openstreetmap', source_id: 'way/77777' },
        { feature_id: 'edge-duplicate-sources', source_type: 'skimap.org', source_id: '17721' },
      ])
    } finally {
      await Promise.all([poolA.end(), poolB.end()])
    }
  }, 30_000)

  it('keeps feature_sources atomic for concurrent getBySourceId calls during a batch update', async () => {
    await resetDatabase(ATOMICITY_DB)
    await getRepository(ATOMICITY_DB)

    const writerPool = createPool(ATOMICITY_DB)
    const readerPool = createPool(ATOMICITY_DB)

    try {
      const importID1 = randomUUID()
      const importID2 = randomUUID()

      const initialFeature = {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [11.1, 47.45] },
        properties: {
          type: 'skiArea',
          id: 'atomic-feature',
          name: 'Atomic Old Name',
          status: 'operating',
          activities: ['downhill'],
          sources: [
            { type: 'openstreetmap', id: 'way/atomic-old' },
            { type: 'openstreetmap', id: 'way/atomic-shared' },
          ],
          places: [],
        },
      } as unknown as Feature

      const updatedFeature = {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [11.1, 47.45] },
        properties: {
          type: 'skiArea',
          id: 'atomic-feature',
          name: 'Atomic New Name',
          status: 'operating',
          activities: ['downhill'],
          sources: [
            { type: 'openstreetmap', id: 'way/atomic-new' },
            { type: 'openstreetmap', id: 'way/atomic-shared' },
          ],
          places: [],
        },
      } as unknown as Feature

      const seedRepo = new Repository(writerPool)
      await seedRepo.upsertBatch([initialFeature], importID1)

      // Deterministic barrier: pause writer immediately after DELETE FROM feature_sources
      // and before INSERT INTO feature_sources + COMMIT.
      let resolvePaused!: () => void
      const pausedAfterDelete = new Promise<void>((resolve) => {
        resolvePaused = resolve
      })
      let releaseWriter!: () => void
      const canContinue = new Promise<void>((resolve) => {
        releaseWriter = resolve
      })

      const origConnect = writerPool.connect.bind(writerPool)
      writerPool.connect = ((...args: unknown[]) => {
        if (typeof args[0] === 'function') {
          return (origConnect as (...a: unknown[]) => unknown)(...args)
        }
        return (origConnect as (...a: unknown[]) => Promise<any>)(...args).then((client) => {
          const origClientQuery = client.query.bind(client)
          client.query = (async (...qArgs: unknown[]) => {
            const result = await origClientQuery(...qArgs)
            const sql = typeof qArgs[0] === 'string' ? qArgs[0] : ''
            if (sql.includes('DELETE FROM feature_sources')) {
              resolvePaused()
              await canContinue
            }
            return result
          }) as typeof client.query
          return client
        })
      }) as Pool['connect']

      const writerRepo = new Repository(writerPool)
      const readerRepo = new Repository(readerPool)

      const updatePromise = writerRepo.upsertBatch([updatedFeature], importID2)
      await pausedAfterDelete

      // Mid-transaction (after DELETE, before INSERT/COMMIT), a concurrent reader must
      // still see the committed old source and shared source — never a 404.
      const midOld = await readerRepo.getBySourceId('openstreetmap', 'way/atomic-old')
      expect((midOld.properties as { name?: string }).name).toBe('Atomic Old Name')

      const midShared = await readerRepo.getBySourceId('openstreetmap', 'way/atomic-shared')
      expect((midShared.properties as { name?: string }).name).toBe('Atomic Old Name')

      releaseWriter()
      await updatePromise

      // After COMMIT, reader sees the new source and updated shared source.
      const postNew = await readerRepo.getBySourceId('openstreetmap', 'way/atomic-new')
      expect((postNew.properties as { name?: string }).name).toBe('Atomic New Name')

      const postShared = await readerRepo.getBySourceId('openstreetmap', 'way/atomic-shared')
      expect((postShared.properties as { name?: string }).name).toBe('Atomic New Name')

      await expect(
        readerRepo.getBySourceId('openstreetmap', 'way/atomic-old')
      ).rejects.toThrow()
    } finally {
      await Promise.all([writerPool.end(), readerPool.end()])
    }
  })

  it('rolls back the entire batch on error and releases the client', async () => {
    await resetDatabase(ROLLBACK_DB)
    await getRepository(ROLLBACK_DB)

    const pool = createPool(ROLLBACK_DB)
    try {
      const repo = new Repository(pool)
      const importID1 = randomUUID()
      const importID2 = randomUUID()

      const original = {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [11.1, 47.45] },
        properties: {
          type: 'skiArea',
          id: 'rollback-feature',
          name: 'Original Name',
          status: 'operating',
          activities: ['downhill'],
          sources: [{ type: 'openstreetmap', id: 'way/rollback-orig' }],
          places: [],
        },
      } as unknown as Feature

      await repo.upsertBatch([original], importID1)

      const modified = {
        ...original,
        properties: {
          ...original.properties,
          name: 'Should Be Rolled Back',
          sources: [{ type: 'openstreetmap', id: 'way/rollback-new' }],
        },
      } as unknown as Feature

      const invalid = {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [11.2, 47.46] },
        properties: {
          type: 'invalidType',
          id: 'rollback-invalid',
          name: 'Invalid',
        },
      } as unknown as Feature

      await expect(
        repo.upsertBatch([modified, invalid], importID2)
      ).rejects.toThrow()

      // Original feature and its source must remain intact, and pool must have no leaked clients.
      const stored = await repo.get('rollback-feature')
      expect((stored.properties as { name?: string }).name).toBe('Original Name')

      const bySource = await repo.getBySourceId('openstreetmap', 'way/rollback-orig')
      expect(bySource.properties.id).toBe('rollback-feature')
      expect(pool.waitingCount).toBe(0)
    } finally {
      await pool.end()
    }
  })

  it('batches SQL queries in DataImporter.import (<= 3 * ceil(N / B)) and skips source insert when empty', async () => {
    await resetDatabase(REGRESSION_DB)
    await getRepository(REGRESSION_DB)

    const pool = createPool(REGRESSION_DB)
    try {
      const counter = instrumentPoolQueryCounter(pool)
      const repo = new Repository(pool)

      // Empty batch should execute zero queries.
      await repo.upsertBatch([], randomUUID())
      expect(counter.totalQueries).toBe(0)

      // Generate a 55-feature dataset so batching with batchSize=20 exercises 3 batches
      // (<= 9 DML queries vs 165 serial queries).
      const tempDir = mkdtempSync(join(tmpdir(), 'openskimap-batch-regression-'))
      tempDirs.push(tempDir)
      const datasetFile = join(tempDir, 'batch_regression.geojson')
      const totalFeatures = 55
      const syntheticFeatures = Array.from({ length: totalFeatures }, (_, i) => ({
        type: 'Feature',
        geometry: {
          type: 'Point',
          coordinates: [11.0 + i * 0.001, 47.4 + i * 0.001],
        },
        properties: {
          type: 'skiArea',
          id: `regression-area-${i}`,
          name: `Regression Area ${i}`,
          status: 'operating',
          activities: ['downhill'],
          sources: [{ type: 'openstreetmap', id: `way/${900000 + i}` }],
          places: [],
        },
      }))
      writeFileSync(
        datasetFile,
        JSON.stringify({ type: 'FeatureCollection', features: syntheticFeatures })
      )

      const batchSize = 20
      const expectedMaxDml = 3 * Math.ceil(totalFeatures / batchSize)

      const importer = new DataImporter(repo, batchSize)
      await importer.import([datasetFile], randomUUID())

      // Regression guard: fails immediately if execution reverts to per-feature queries.
      expect(counter.dmlQueries).toBeGreaterThan(0)
      expect(counter.dmlQueries).toBeLessThanOrEqual(expectedMaxDml)
      expect(counter.dmlQueries).toBeLessThan(totalFeatures)

      // Batch with no sources should run only 2 DML queries (features upsert + feature_sources delete).
      counter.reset()
      await repo.upsertBatch(
        [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [11.1, 47.45] },
            properties: {
              type: 'spot',
              id: 'no-source-1',
              name: 'No Source Spot 1',
            },
          } as unknown as Feature,
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [11.2, 47.46] },
            properties: {
              type: 'spot',
              id: 'no-source-2',
              name: 'No Source Spot 2',
              sources: [],
            },
          } as unknown as Feature,
        ],
        randomUUID()
      )
      expect(counter.dmlQueries).toBe(2)
      expect(
        counter.executedSql.some((sql) => sql.includes('INSERT INTO feature_sources'))
      ).toBe(false)
    } finally {
      await pool.end()
    }
  })
})
