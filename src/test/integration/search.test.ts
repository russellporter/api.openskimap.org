import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import getRepository from '../../RepositoryFactory.ts'
import type { Repository } from '../../Repository.ts'
import { createApp } from '../../app.ts'
import type { LocationFeature } from '../../types.ts'

describe('GET /search', () => {
  let app: any
  let repository: Repository

  beforeAll(async () => {
    repository = await getRepository()
    app = createApp(repository)
  })

  describe('Valid searches', () => {
    it('returns results for exact name match', async () => {
      const response = await request(app)
        .get('/search?query=Garmisch')
        .expect(200)
        .expect('Content-Type', /json/)

      expect(response.body).toBeInstanceOf(Array)
      expect(response.body.length).toBeGreaterThan(0)
      expect(response.body[0]).toHaveProperty('type', 'Feature')
      expect(response.body[0]).toHaveProperty('properties')
      expect(response.body[0]).toHaveProperty('geometry')
    })

    it('returns results for exact name match with single character second word', async () => {
      const response = await request(app)
        .get('/search?query=Garmisch%20L')
        .expect(200)
        .expect('Content-Type', /json/)

      expect(response.body).toBeInstanceOf(Array)
      expect(response.body.length).toBeGreaterThan(0)
      expect(response.body[0].properties).toHaveProperty('type', 'skiArea')
      expect(response.body[0].properties).toHaveProperty('name', 'Garmisch Loipen')
    })

    it('returns results for partial name match', async () => {
      const response = await request(app)
        .get('/search?query=Eckbauer')
        .expect(200)

      expect(response.body).toBeInstanceOf(Array)
      expect(response.body.length).toBeGreaterThan(0)
    })

    it('is case insensitive', async () => {
      const response1 = await request(app)
        .get('/search?query=garmisch')
        .expect(200)

      const response2 = await request(app)
        .get('/search?query=GARMISCH')
        .expect(200)

      expect(response1.body).toEqual(response2.body)
      expect(response1.body.length).toBeGreaterThan(0)
    })

    it('prioritizes ski areas over lifts and runs', async () => {
      const response = await request(app)
        .get('/search?query=Garmisch')
        .expect(200)

        const types = response.body.map((f: any) => f.properties.type)
        const firstSkiAreaIndex = types.indexOf('skiArea')
        const firstLiftIndex = types.indexOf('lift')
        const firstRunIndex = types.indexOf('run')

        expect(firstSkiAreaIndex).toBeLessThan(firstLiftIndex)
        expect(firstLiftIndex).toBeLessThan(firstRunIndex)
    })

    it('returns relevant results for a single character (tsvector only, no ILIKE fallback)', async () => {
      // Single character queries only use tsvector search (word boundary matching)
      // to avoid slow full-table scans. This returns fewer results but is much faster.
      const response = await request(app)
        .get('/search?query=a')
        .expect(200)

      const names = response.body.map((f: any) => f.properties.name)
      expect(names).toMatchInlineSnapshot(`
        [
          "Alpspitzbahn",
        ]
      `)
    })

    it('returns relevant results for a two characters', async () => {
      const response = await request(app)
        .get('/search?query=al')
        .expect(200)

      const names = response.body.map((f: any) => f.properties.name)
      expect(names).toMatchInlineSnapshot(`
        [
          "Alpspitzbahn",
        ]
      `)
    })

    it('returns relevant results for a place search', async () => {
      const response = await request(app)
        .get('/search?query=Garmisch-Partenkirchen')
        .expect(200)

      const names = response.body.map((f: any) => f.properties.name)
      expect(names).toMatchInlineSnapshot(`
        [
          "Skigebiet Garmisch-Classic",
          "Garmisch Loipen",
          "Skigebiet Eckbauer",
          "Hausbergbahn",
          "Kreuzjochlift",
          "Kreuzeckbahn",
          "Graseckbahn",
          "Alpspitzbahn",
          "Mittlerer Skiweg",
          "Kreuzwankl-Umfahrung",
        ]
      `)
    })

    it('returns relevant results for an alternate place search', async () => {
      const response = await request(app)
        .get('/search?query=Garmisch%20Partenkirchen')
        .expect(200)

      const names = response.body.map((f: any) => f.properties.name)
      expect(names).toMatchInlineSnapshot(`
        [
          "Skigebiet Garmisch-Classic",
          "Garmisch Loipen",
          "Skigebiet Eckbauer",
          "Hausbergbahn",
          "Kreuzjochlift",
          "Kreuzeckbahn",
          "Graseckbahn",
          "Alpspitzbahn",
          "Mittlerer Skiweg",
          "Kreuzwankl-Umfahrung",
        ]
      `)
    })

    it('returns relevant results for a second word match', async () => {
      const response = await request(app)
        .get('/search?query=Skiweg')
        .expect(200)

      const names = response.body.map((f: any) => f.properties.name)
      expect(names).toMatchInlineSnapshot(`
        [
          "Mittlerer Skiweg",
        ]
      `)
    });

    describe('Accent-insensitive search', () => {
      it('finds accented ski area with unaccented query', async () => {
        const response = await request(app)
          .get('/search?query=Grun')
          .expect(200)

        const names = response.body.map((f: any) => f.properties.name)
        expect(names).toContain('Grün-Pröller')
      })

      it('finds accented ski area with fully accented query', async () => {
        const response = await request(app)
          .get('/search?query=Gr%C3%BCn')
          .expect(200)

        const names = response.body.map((f: any) => f.properties.name)
        expect(names).toContain('Grün-Pröller')
      })

      it('finds accented ski area by unaccented second word', async () => {
        const response = await request(app)
          .get('/search?query=Proll')
          .expect(200)

        const names = response.body.map((f: any) => f.properties.name)
        expect(names).toContain('Grün-Pröller')
      })
    })

    it('returns empty array for no matches', async () => {
      const response = await request(app)
        .get('/search?query=NonexistentSkiArea12345')
        .expect(200)

      expect(response.body).toEqual([])
    })

    it('returns empty array for empty query', async () => {
      const response = await request(app)
        .get('/search?query=')
        .expect(200)

      expect(response.body).toEqual([])
    })

    it('trims whitespace from query', async () => {
      const response = await request(app)
        .get('/search?query=  Garmisch  ')
        .expect(200)

      expect(response.body.length).toBeGreaterThan(0)
    })

    it('prefers word-start matches over word-middle matches', async () => {
      const response = await request(app)
        .get('/search?query=eck')
        .expect(200)

      const names = response.body.map((f: any) => f.properties.name)

      // "Eckbauer" (word start) should rank higher than
      // "Graseckbahn" or "Kreuzeckbahn" (word middle)
      expect(names).toMatchInlineSnapshot(`
        [
          "Skigebiet Eckbauer",
          "Graseckbahn",
          "Kreuzeckbahn",
        ]
      `)
    })
  })

  describe('Special characters and input sanitization', () => {
    it("handles apostrophes like Val d'Isère without tsquery errors", async () => {
      const response = await request(app)
        .get("/search?query=Val%20d%27Is%C3%A8re")
        .expect(200)
        .expect('Content-Type', /json/)

      expect(response.body).toBeInstanceOf(Array)
    })

    it('handles unbalanced parentheses like test( without tsquery errors', async () => {
      const response = await request(app)
        .get('/search?query=test(')
        .expect(200)
        .expect('Content-Type', /json/)

      expect(response.body).toBeInstanceOf(Array)
    })

    it('returns empty array for tsquery operator-only queries', async () => {
      const response = await request(app)
        .get('/search?query=' + encodeURIComponent('&|!:<>'))
        .expect(200)
        .expect('Content-Type', /json/)

      expect(response.body).toEqual([])
    })

    it('returns empty array for wildcard-only and punctuation-only queries', async () => {
      for (const query of ['%', '%%%', '___', '(((', "'"]) {
        const response = await request(app)
          .get('/search?query=' + encodeURIComponent(query))
          .expect(200)
          .expect('Content-Type', /json/)

        expect(response.body).toEqual([])
      }
    })

    it('handles characters that unaccent expands to tsquery syntax', async () => {
      for (const query of ['d’Isère', 'Garmisch ⑴', 'ŉ', 'ː', 'ʹ', "a\t'", 'a\\', 'a ＼', '½', 'test & (b | !c):* <-> d']) {
        await request(app)
          .get('/search?query=' + encodeURIComponent(query))
          .expect(200)
      }
    })

    it('finds locations by names containing punctuation or combining marks', async () => {
      const importId = randomUUID()
      const names = [
        "Val d'Isère", 'Val d’Arly', 'St.Anton', 'Maiskogel/Kaprun', 'Lift 10-12', 'İkizdere', 'กิ่วลม', 'हिमालय', '志賀高原', 'Шерегеш',
      ]
      try {
        await repository.upsertLocationsBatch(
          names.map((name): LocationFeature => ({
            type: 'Feature',
            properties: { id: randomUUID(), type: 'village', name },
            geometry: { type: 'Point', coordinates: [0, 0] },
          })),
          importId
        )

        for (const name of names) {
          const response = await request(app)
            .get('/search?types=village&query=' + encodeURIComponent(name))
            .expect(200)

          expect(response.body.map((f: any) => f.properties.name)).toEqual([name])
        }
      } finally {
        await repository.removeLocationsExceptImport(randomUUID())
      }
    })

    it('does not treat % or _ as LIKE/ILIKE wildcards in fallback search', async () => {
      const response = await request(app)
        .get('/search?query=' + encodeURIComponent('a%b_c'))
        .expect(200)
        .expect('Content-Type', /json/)

      expect(response.body).toEqual([])
    })
  })

  describe('Error handling', () => {
    it('returns 400 for missing query parameter', async () => {
      const response = await request(app)
        .get('/search')
        .expect(400)
        .expect('Content-Type', /json/)

      expect(response.body).toHaveProperty('error')
    })

    it('returns 400 for non-string query parameter', async () => {
      const response = await request(app)
        .get('/search?query[]=invalid')
        .expect(400)

      expect(response.body).toHaveProperty('error')
    })

    it('returns 400 for oversized query parameter', async () => {
      const oversizedQuery = 'a'.repeat(201)
      const response = await request(app)
        .get(`/search?query=${oversizedQuery}`)
        .expect(400)
        .expect('Content-Type', /json/)

      expect(response.body).toHaveProperty('error')
    })

    it('allows query parameter at maximum length', async () => {
      const maxLengthQuery = 'a'.repeat(200)
      const response = await request(app)
        .get(`/search?query=${maxLengthQuery}`)
        .expect(200)
        .expect('Content-Type', /json/)

      expect(response.body).toBeInstanceOf(Array)
    })
  })

  describe('CORS headers', () => {
    it('includes CORS headers in response', async () => {
      const response = await request(app)
        .get('/search?query=test')
        .expect(200)

      expect(response.headers['access-control-allow-origin']).toBe('*')
      expect(response.headers['access-control-allow-methods']).toBe('GET')
    })
  })

  describe('GeoJSON format', () => {
    it('returns valid GeoJSON features', async () => {
      const response = await request(app)
        .get('/search?query=Garmisch')
        .expect(200)

      expect(response.body.length).toBeGreaterThan(0)
      const feature = response.body[0]
      expect(feature.type).toBe('Feature')
      expect(feature.geometry).toBeDefined()
      expect(feature.geometry.type).toBeDefined()
      expect(feature.geometry.coordinates).toBeDefined()
      expect(feature.properties).toBeDefined()
      expect(feature.properties.type).toBeDefined()
    })
  })

  describe('Rank weighting', () => {
    it('uses run length as tiebreaker when name matches are similar', async () => {
      // For place searches, both ski areas match similarly (both contain the place)
      // so rank (based on run length) becomes the tiebreaker
      const response = await request(app)
        .get('/search?query=Garmisch-Partenkirchen')
        .expect(200)

      expect(response.body.length).toBeGreaterThan(0)

      // Get the ski area results
      const skiAreas = response.body.filter((f: any) => f.properties.type === 'skiArea')
      const classicIndex = skiAreas.findIndex((f: any) => f.properties.name === 'Skigebiet Garmisch-Classic')
      const loipenIndex = skiAreas.findIndex((f: any) => f.properties.name === 'Garmisch Loipen')

      // Both should be found
      expect(classicIndex).toBeGreaterThanOrEqual(0)
      expect(loipenIndex).toBeGreaterThanOrEqual(0)

      // Classic has ~35.6km of runs vs Loipen's ~14.3km
      // When name matching is similar, Classic ranks higher due to greater run length
      expect(classicIndex).toBeLessThan(loipenIndex)
    })

    it('still prioritizes name prefix matches over run length', async () => {
      // Both match "Garmisch" at word boundaries (both get boundary_bonus=20)
      // But "Garmisch Loipen" starts with "Garmisch" (name_score=2)
      // while "Skigebiet Garmisch-Classic" has "Garmisch" later in name (name_score=1)
      // Despite Classic having more run length, name position takes priority
      const response = await request(app)
        .get('/search?query=Garmisch')
        .expect(200)

      const skiAreas = response.body.filter((f: any) => f.properties.type === 'skiArea')
      const classicIndex = skiAreas.findIndex((f: any) => f.properties.name === 'Skigebiet Garmisch-Classic')
      const loipenIndex = skiAreas.findIndex((f: any) => f.properties.name === 'Garmisch Loipen')

      // Both should be found
      expect(classicIndex).toBeGreaterThanOrEqual(0)
      expect(loipenIndex).toBeGreaterThanOrEqual(0)

      // Loipen should rank higher due to better name match, confirming that
      // name matching is still more important than run length
      expect(loipenIndex).toBeLessThan(classicIndex)
    })
  })

  describe('Locations (peaks and settlements) and type filtering', () => {
    const testImportId = randomUUID()
    const testLocations: LocationFeature[] = [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [11.0955, 47.4917] },
        properties: {
          id: 'test_loc_town_garmisch',
          type: 'town',
          name: 'Garmisch-Partenkirchen',
          population: 27482,
          hasWikidata: true,
          country: 'Germany',
          countryCode: 'DE',
          region: 'Bavaria',
          regionCode: 'DE-BY',
        },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [11.05, 47.45] },
        properties: {
          id: 'test_loc_peak_garmisch',
          type: 'peak',
          name: 'Garmischer Kopf',
          elevation: 2400,
          prominence: 300,
          hasWikidata: true,
          country: 'Germany',
          countryCode: 'DE',
          region: 'Bavaria',
          regionCode: 'DE-BY',
        },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [11.582, 48.1351] },
        properties: {
          id: 'test_loc_city_munich',
          type: 'city',
          name: 'München',
          altNames: ['Munich'],
          population: 1512491,
          hasWikidata: true,
          country: 'Germany',
          countryCode: 'DE',
          region: 'Bavaria',
          regionCode: 'DE-BY',
        },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [15.1, 48.2] },
        properties: {
          id: 'test_loc_peak_munich_hill',
          type: 'peak',
          name: 'Münichreitherstein',
          elevation: 861,
          country: 'Austria',
          countryCode: 'AT',
          region: 'Lower Austria',
          regionCode: 'AT-3',
        },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [11.028, 47.475] },
        properties: {
          id: 'test_loc_village_grainau',
          type: 'village',
          name: 'Grainau',
          population: 3500,
          country: 'Germany',
          countryCode: 'DE',
          region: 'Bavaria',
          regionCode: 'DE-BY',
        },
      },
    ]

    beforeAll(async () => {
      await repository.upsertLocationsBatch(testLocations, testImportId)
    })

    afterAll(async () => {
      await repository.removeLocationsExceptImport(randomUUID())
    })

    it('ranks skiArea > peak > town > locality-only lifts/runs for Garmisch', async () => {
      const response = await request(app)
        .get('/search?query=Garmisch')
        .expect(200)

      const items = response.body.map((f: any) => ({
        type: f.properties.type,
        name: f.properties.name,
      }))

      const skiAreaIdx = items.findIndex((i: any) => i.name === 'Garmisch Loipen')
      const peakIdx = items.findIndex((i: any) => i.name === 'Garmischer Kopf')
      const townIdx = items.findIndex((i: any) => i.name === 'Garmisch-Partenkirchen')
      const localityLiftIdx = items.findIndex((i: any) => i.type === 'lift')

      expect(skiAreaIdx).toBeGreaterThanOrEqual(0)
      expect(peakIdx).toBeGreaterThan(skiAreaIdx)
      expect(townIdx).toBeGreaterThan(peakIdx)
      expect(localityLiftIdx).toBeGreaterThan(townIdx)
    })

    it('matches localized alternate names such as Munich -> München above prefix-only peaks', async () => {
      const response = await request(app)
        .get('/search?query=Munich')
        .expect(200)

      expect(response.body.length).toBeGreaterThanOrEqual(2)
      expect(response.body[0].properties).toMatchObject({
        id: 'test_loc_city_munich',
        type: 'city',
        name: 'München',
        country: 'Germany',
        region: 'Bavaria',
      })
      expect(response.body[1].properties).toMatchObject({
        id: 'test_loc_peak_munich_hill',
        type: 'peak',
        name: 'Münichreitherstein',
      })
    })

    it('filters by individual types and place alias', async () => {
      const peakOnly = await request(app)
        .get('/search?query=Garmisch&types=peak')
        .expect(200)
      expect(peakOnly.body.map((f: any) => f.properties.type)).toEqual(['peak'])

      const placeAlias = await request(app)
        .get('/search?query=Garmisch&types=place')
        .expect(200)
      expect(placeAlias.body.map((f: any) => f.properties.type)).toEqual(['town'])

      const cityOnly = await request(app)
        .get('/search?query=Garmisch&types=city')
        .expect(200)
      expect(cityOnly.body).toEqual([])

      const skiOnly = await request(app)
        .get('/search?query=Garmisch&types=skiArea,lift,run')
        .expect(200)
      expect(skiOnly.body.every((f: any) => ['skiArea', 'lift', 'run'].includes(f.properties.type))).toBe(true)

      const villageOnly = await request(app)
        .get('/search?query=Grainau&types=village')
        .expect(200)
      expect(villageOnly.body.map((f: any) => f.properties.name)).toEqual(['Grainau'])
    })

    it('returns 400 for invalid types parameter', async () => {
      await request(app)
        .get('/search?query=Garmisch&types=invalidType')
        .expect(400)
    })
  })

  describe('Two-phase trigram fallback gating', () => {
    const getQueryCalls = (
      spy: ReturnType<typeof vi.spyOn>
    ): Array<{ sql: string; params: unknown[] }> =>
      spy.mock.calls.map((args: unknown[]) => ({
        sql: String(args[0]),
        params: (args[1] as unknown[]) ?? [],
      }))

    it('skips trigram fallback when primary feature matches fill limit', async () => {
      const pool = (repository as any).pool
      const querySpy = vi.spyOn(pool, 'query')

      try {
        const results = await repository.search('Garmisch-Partenkirchen', 10)
        expect(results).toHaveLength(10)

        const calls = getQueryCalls(querySpy)
        const featureQueries = calls.filter(c => c.sql.includes('FROM features'))
        expect(featureQueries).toHaveLength(1)
        expect(featureQueries[0].sql).toContain('searchable_text_ts')
        expect(featureQueries[0].sql).not.toContain('ILIKE')
      } finally {
        querySpy.mockRestore()
      }
    })

    it('skips trigram fallback when primary features plus locations fill limit', async () => {
      const importId = randomUUID()
      const eckLocation: LocationFeature = {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [11.12, 47.48] },
        properties: {
          id: 'test_loc_peak_eckstein',
          type: 'peak',
          name: 'Eckstein',
          elevation: 2100,
          country: 'Germany',
          countryCode: 'DE',
          region: 'Bavaria',
          regionCode: 'DE-BY',
        },
      }

      await repository.upsertLocationsBatch([eckLocation], importId)
      const pool = (repository as any).pool
      const querySpy = vi.spyOn(pool, 'query')

      try {
        // 1 primary feature ("Skigebiet Eckbauer") + 1 location ("Eckstein") = 2 === limit
        const results = await repository.search('eck', 2)
        expect(results.map((f: any) => f.properties.name)).toEqual([
          'Skigebiet Eckbauer',
          'Eckstein',
        ])

        const calls = getQueryCalls(querySpy)
        const featureQueries = calls.filter(c => c.sql.includes('FROM features'))
        expect(featureQueries).toHaveLength(1)
        expect(featureQueries[0].sql).not.toContain('ILIKE')
      } finally {
        querySpy.mockRestore()
        await repository.removeLocationsExceptImport(randomUUID())
      }
    })

    it('runs targeted trigram fallback with remainingLimit and excludeIds for sparse queries', async () => {
      const pool = (repository as any).pool
      const querySpy = vi.spyOn(pool, 'query')

      try {
        const results = await repository.search('eck', 10, ['skiArea', 'lift', 'run'])
        const names = results.map((f: any) => f.properties.name)
        const ids = results.map((f: any) => f.properties.id)

        expect(names).toEqual([
          'Skigebiet Eckbauer',
          'Graseckbahn',
          'Kreuzeckbahn',
        ])
        expect(new Set(ids).size).toBe(ids.length)

        const calls = getQueryCalls(querySpy)
        const featureQueries = calls.filter(c => c.sql.includes('FROM features'))
        expect(featureQueries).toHaveLength(2)

        const [primaryCall, fallbackCall] = featureQueries
        expect(primaryCall.sql).toContain('searchable_text_ts')
        expect(primaryCall.sql).not.toContain('ILIKE')

        expect(fallbackCall.sql).toContain('ILIKE')
        expect(fallbackCall.sql).toContain('id != ALL(')
        // Primary matched 1 row ("Skigebiet Eckbauer"), so fallback excludes its ID and uses remainingLimit = 9
        expect(fallbackCall.params[2]).toEqual([ids[0]])
        expect(fallbackCall.params[3]).toBe(9)
      } finally {
        querySpy.mockRestore()
      }
    })

    it('handles trigram fallback when there are zero primary matches (empty excludeIds)', async () => {
      const pool = (repository as any).pool
      const querySpy = vi.spyOn(pool, 'query')

      try {
        const results = await repository.search('zeck', 10, ['skiArea', 'lift', 'run'])
        expect(results.map((f: any) => f.properties.name)).toEqual(['Kreuzeckbahn'])

        const calls = getQueryCalls(querySpy)
        const featureQueries = calls.filter(c => c.sql.includes('FROM features'))
        expect(featureQueries).toHaveLength(2)
        expect(featureQueries[1].sql).toContain('ILIKE')
        expect(featureQueries[1].params[2]).toEqual([])
        expect(featureQueries[1].params[3]).toBe(10)
      } finally {
        querySpy.mockRestore()
      }
    })
  })

  describe('Precomputed name_lower column', () => {
    const getQueryCalls = (
      spy: ReturnType<typeof vi.spyOn>
    ): Array<{ sql: string; params: unknown[] }> =>
      spy.mock.calls.map((args: unknown[]) => ({
        sql: String(args[0]),
        params: (args[1] as unknown[]) ?? [],
      }))

    it('reads f.name_lower and avoids properties->>\'name\' in both tsvector and trigram search queries', async () => {
      const pool = (repository as any).pool
      const querySpy = vi.spyOn(pool, 'query')

      try {
        const results = await repository.search('eck', 10, ['skiArea', 'lift', 'run'])
        expect(results.map((f: any) => f.properties.name)).toEqual([
          'Skigebiet Eckbauer',
          'Graseckbahn',
          'Kreuzeckbahn',
        ])

        const calls = getQueryCalls(querySpy)
        const featureQueries = calls.filter(c => c.sql.includes('FROM features'))
        expect(featureQueries).toHaveLength(2)

        for (const call of featureQueries) {
          expect(call.sql).toContain('f.name_lower AS norm_name')
          expect(call.sql).not.toContain("properties->>'name'")
        }
      } finally {
        querySpy.mockRestore()
      }
    })

    it('populates and updates name_lower for accented, empty, renamed, and null-name features', async () => {
      const pool = (repository as any).pool
      const importId = randomUUID()
      const testIds = [
        'test_name_lower_accented',
        'test_name_lower_empty',
        'test_name_lower_unnamed',
      ]

      const makeRun = (id: string, name: string | null, locality: string): any => ({
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: [
            [11.0, 47.0],
            [11.01, 47.01],
          ],
        },
        properties: {
          id,
          type: 'run',
          name,
          uses: ['downhill'],
          places: [
            {
              iso3166_1Alpha2: 'DE',
              localized: {
                en: {
                  country: 'Germany',
                  region: 'Bavaria',
                  locality,
                },
              },
            },
          ],
          skiAreas: [],
          sources: [],
        },
      })

      try {
        await repository.upsertBatch(
          [
            makeRun('test_name_lower_accented', 'Ötztal Gläcier', 'Zyxqwertville'),
            makeRun('test_name_lower_empty', '', 'Zyxqwertville'),
            makeRun('test_name_lower_unnamed', null, 'Zyxqwertville'),
          ],
          importId
        )

        const initial = await pool.query(
          `SELECT id, name_lower
           FROM features
           WHERE id = ANY($1::varchar[])
           ORDER BY id`,
          [testIds]
        )
        expect(initial.rows).toEqual([
          { id: 'test_name_lower_accented', name_lower: 'otztal glacier' },
          { id: 'test_name_lower_empty', name_lower: '' },
          { id: 'test_name_lower_unnamed', name_lower: null },
        ])

        // Unnamed feature matches via locality with name_score = 0, ranked below a named match.
        const searchBeforeRename = await repository.search('otztal', 10, ['run'])
        expect(searchBeforeRename.map((f: any) => f.properties.id)).toContain('test_name_lower_accented')

        // Trigram fallback finds accented name by mid-word substring.
        const trigramBeforeRename = await repository.search('glaci', 10, ['run'])
        expect(trigramBeforeRename.map((f: any) => f.properties.id)).toContain('test_name_lower_accented')

        // Unnamed feature is still searchable via locality without errors.
        const localitySearch = await repository.search('Zyxqwertville', 10, ['run'])
        expect(localitySearch.map((f: any) => f.properties.id)).toContain('test_name_lower_unnamed')

        // Re-upsert: rename accented feature, clear empty feature to null, name the unnamed feature.
        await repository.upsertBatch(
          [
            makeRun('test_name_lower_accented', 'Chamonix Vallée', 'Zyxqwertville'),
            makeRun('test_name_lower_empty', null, 'Zyxqwertville'),
            makeRun('test_name_lower_unnamed', 'Zyxqwertville Direct', 'Zyxqwertville'),
          ],
          importId
        )

        const updated = await pool.query(
          `SELECT id, name_lower
           FROM features
           WHERE id = ANY($1::varchar[])
           ORDER BY id`,
          [testIds]
        )
        expect(updated.rows).toEqual([
          { id: 'test_name_lower_accented', name_lower: 'chamonix vallee' },
          { id: 'test_name_lower_empty', name_lower: null },
          { id: 'test_name_lower_unnamed', name_lower: 'zyxqwertville direct' },
        ])

        // Named feature ("Zyxqwertville Direct") should now outrank the locality-only features.
        const localitySearchAfter = await repository.search('Zyxqwertville', 10, ['run'])
        expect(localitySearchAfter[0].properties.id).toBe('test_name_lower_unnamed')
      } finally {
        await pool.query('DELETE FROM features WHERE id = ANY($1::varchar[])', [testIds])
      }
    })
  })
})
