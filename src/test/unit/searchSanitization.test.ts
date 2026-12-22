import type { Pool } from 'pg'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'

import { createApp } from '../../app.ts'
import { buildTsQuery, escapeLikePattern, Repository } from '../../Repository.ts'

describe('buildTsQuery', () => {
  it('builds prefix tsquery for multi-word queries', () => {
    expect(buildTsQuery('Garmisch Classic')).toBe('garmisch:* & classic:*')
  })

  it('splits apostrophes and preserves accented characters', () => {
    expect(buildTsQuery("Val d'Isère")).toBe('val:* & d:* & isère:*')
  })

  it('normalizes NFD decomposed accented characters', () => {
    expect(buildTsQuery("Val d'Ise\u0300re")).toBe('val:* & d:* & isère:*')
  })

  it('splits hyphenated queries into clean tokens', () => {
    expect(buildTsQuery('Garmisch-Partenkirchen')).toBe('garmisch:* & partenkirchen:*')
  })

  it('strips tsquery syntax metacharacters', () => {
    expect(buildTsQuery('test(')).toBe('test:*')
    expect(buildTsQuery("a'b(c)d&e|f!g:h<i>j\\k*l")).toBe(
      'a:* & b:* & c:* & d:* & e:* & f:* & g:* & h:* & i:* & j:* & k:* & l:*'
    )
  })

  it('returns null when no valid lexeme tokens remain', () => {
    expect(buildTsQuery('')).toBeNull()
    expect(buildTsQuery('   ')).toBeNull()
    expect(buildTsQuery('&|!:<>')).toBeNull()
    expect(buildTsQuery('(((')).toBeNull()
    expect(buildTsQuery("'")).toBeNull()
    expect(buildTsQuery('%')).toBeNull()
  })
})

describe('escapeLikePattern', () => {
  it('escapes backslash, percent, and underscore', () => {
    expect(escapeLikePattern('100% pure_snow\\ice')).toBe('100\\% pure\\_snow\\\\ice')
  })

  it('leaves normal strings unchanged', () => {
    expect(escapeLikePattern('garmisch-partenkirchen')).toBe('garmisch-partenkirchen')
  })
})

describe('GET /search with mockPool validation', () => {
  it('never passes unsanitized tsquery tokens to to_tsquery', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const mockPool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params })
        if (/\bto_tsquery\s*\(/i.test(sql)) {
          const tsqueryParam = String(params[1] ?? '')
          const tokens = tsqueryParam.split(/\s*&\s*/).map((t) => t.replace(/:\*$/, ''))
          if (tokens.some((token) => /['()&|!:<>\\*]/.test(token) || token.length === 0)) {
            const err = Object.assign(new Error(`syntax error in tsquery: "${tsqueryParam}"`), {
              code: '42601',
            })
            throw err
          }
        }
        return { rows: [] }
      }),
    } as unknown as Pool

    const app = createApp(new Repository(mockPool))

    await request(app).get("/search?query=Val%20d%27Isere").expect(200)
    expect(queries.length).toBeGreaterThan(0)
    expect(queries[0].params[1]).toBe('val:* & d:* & isere:*')

    queries.length = 0
    await request(app).get('/search?query=test(').expect(200)
    expect(queries.length).toBeGreaterThan(0)
    expect(queries[0].params[1]).toBe('test:*')

    queries.length = 0
    await request(app).get('/search?query=' + encodeURIComponent('&|!:<>')).expect(200)
    expect(queries.length).toBe(0)

    queries.length = 0
    await request(app).get('/search?query=' + encodeURIComponent('(((')).expect(200)
    expect(queries.length).toBe(0)
  })

  it('returns clean JSON 500 response when repository.search throws', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failingPool = {
      query: vi.fn(async () => {
        throw new Error('database connection lost')
      }),
    } as unknown as Pool

    const app = createApp(new Repository(failingPool))
    const response = await request(app)
      .get('/search?query=Garmisch')
      .expect(500)
      .expect('Content-Type', /json/)

    expect(response.body).toEqual({ error: 'Search failed' })
    expect(consoleSpy).toHaveBeenCalled()
    consoleSpy.mockRestore()
  })
})
