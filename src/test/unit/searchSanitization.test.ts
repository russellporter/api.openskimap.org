import type { Pool } from 'pg'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'

import { createApp } from '../../app.ts'
import { escapeLikePattern, Repository } from '../../Repository.ts'

describe('escapeLikePattern', () => {
  it('escapes backslash, percent, and underscore', () => {
    expect(escapeLikePattern('100% pure_snow\\ice')).toBe('100\\% pure\\_snow\\\\ice')
  })

  it('leaves normal strings unchanged', () => {
    expect(escapeLikePattern('garmisch-partenkirchen')).toBe('garmisch-partenkirchen')
  })
})

describe('GET /search error handling', () => {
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
