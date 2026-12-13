import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import TheMovieDb from '@server/api/themoviedb';
import {
  avranaDiscoverRules,
  avranaHomeWindow,
  avranaRulesDeps,
} from '@server/lib/avranaDiscoverRules';
import type { Request } from 'express';

const day = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * 86400 * 1000).toISOString().slice(0, 10);

function fakeReq(headers: Record<string, string> = {}): Request {
  const lower = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
  );
  return { header: (name: string) => lower[name.toLowerCase()] } as Request;
}

// US release types per film id, as TMDB's release_dates gives them.
const usReleases: Record<number, { type: number; release_date: string }[]> = {
  1: [{ type: 4, release_date: `${day(-30)}T00:00:00.000Z` }], // out digitally
  2: [{ type: 3, release_date: `${day(-10)}T00:00:00.000Z` }], // cinemas only
  3: [{ type: 4, release_date: `${day(40)}T00:00:00.000Z` }], // digital date announced
  4: [], // old film, no US home dates listed
};

const film = (id: number, extra: object = {}) => ({
  id,
  mediaType: 'movie',
  adult: false,
  originalLanguage: 'en',
  releaseDate: day(-20),
  ...extra,
});
const show = (id: number, extra: object = {}) => ({
  id,
  mediaType: 'tv',
  originalLanguage: 'en',
  firstAirDate: day(-5),
  genreIds: [18],
  originCountry: ['US'],
  ...extra,
});

describe('avranaDiscoverRules', () => {
  beforeEach(() => {
    process.env.AVRANA_DISCOVER_RULES = 'on';
    avranaRulesDeps.tmdb = () =>
      ({
        getMovie: async ({ movieId }: { movieId: number }) => {
          if (movieId === 99) throw new Error('TMDB down');
          return {
            release_dates: {
              results: [
                { iso_3166_1: 'US', release_dates: usReleases[movieId] ?? [] },
              ],
            },
          };
        },
      }) as never;
  });
  afterEach(() => {
    delete process.env.AVRANA_DISCOVER_RULES;
    avranaRulesDeps.tmdb = () => new TheMovieDb();
  });

  it('changes nothing when the switch is off', async () => {
    delete process.env.AVRANA_DISCOVER_RULES;
    const list = [film(2, { originalLanguage: 'ko' })];
    assert.deepEqual(
      await avranaDiscoverRules(fakeReq(), 'released', list),
      list
    );
  });

  it('changes nothing for API-key callers (Avrana Core on-behalf, admin key)', async () => {
    const list = [film(2, { originalLanguage: 'ko' })];
    assert.deepEqual(
      await avranaDiscoverRules(
        fakeReq({ 'X-Api-Key': 'k' }),
        'released',
        list
      ),
      list
    );
    assert.deepEqual(
      await avranaDiscoverRules(
        fakeReq({ 'X-API-User': '5' }),
        'released',
        list
      ),
      list
    );
  });

  it('keeps English films out for home and drops cinema-only, foreign and adult', async () => {
    const out = await avranaDiscoverRules(fakeReq(), 'released', [
      film(1),
      film(2),
      film(1, { originalLanguage: 'es' }),
      film(1, { adult: true }),
      film(4, { releaseDate: day(-400) }),
      film(99),
    ]);
    assert.deepEqual(
      out.map((r) => r.id),
      [1, 4]
    );
  });

  it('upcoming keeps a film only when a US digital or disc date is announced', async () => {
    const out = await avranaDiscoverRules(fakeReq(), 'upcoming', [
      film(3, { releaseDate: day(10) }),
      film(2, { releaseDate: day(10) }),
    ]);
    assert.deepEqual(
      out.map((r) => r.id),
      [3]
    );
  });

  it('shows: aired English shows stay; foreign, Japanese animation and unaired go', async () => {
    const out = await avranaDiscoverRules(fakeReq(), 'released', [
      show(10),
      show(11, { originalLanguage: 'ko' }),
      show(12, { genreIds: [16], originCountry: ['JP'] }),
      show(13, { firstAirDate: day(30) }),
      { id: 14, mediaType: 'person' },
    ]);
    assert.deepEqual(
      out.map((r) => r.id),
      [10]
    );
    const upcoming = await avranaDiscoverRules(fakeReq(), 'upcoming', [
      show(13, { firstAirDate: day(30) }),
    ]);
    assert.equal(upcoming.length, 1);
  });
});

describe('avranaHomeWindow', () => {
  it('spans today to 60 days ahead', () => {
    const now = new Date('2026-12-12T20:00:00Z');
    assert.deepEqual(avranaHomeWindow(now), {
      releaseDateGte: '2026-12-12',
      releaseDateLte: '2027-02-10',
    });
  });
});
