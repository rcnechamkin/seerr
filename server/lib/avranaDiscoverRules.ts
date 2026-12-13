/**
 * Avrana: the house rules for what Discover lists show, the same ones Avrana Core's own Discover uses
 * (services/avrana-core/internal/providers/sources/tmdb.go):
 *  - English originals only (this also keeps out Japanese anime; Japanese-made animation is dropped too);
 *  - never adult;
 *  - films only once out for home viewing: a US digital (4) or disc (5) release on or before today, or a first
 *    release at least a year ago; on the "upcoming" lists a film stays only if such a US date is announced;
 *  - shows only once they have started airing (upcoming lists: once a first air date is known).
 *
 * Off unless AVRANA_DISCOVER_RULES=on, and only for signed-in sessions (the TV app, Seerr's own web pages):
 * any call that presents an X-Api-Key (Avrana Core's on-behalf key, the admin key, scripts) gets Seerr's
 * unfiltered answer exactly as before.
 */
import TheMovieDb from '@server/api/themoviedb';
import logger from '@server/logger';
import type { Request } from 'express';

export type AvranaListKind = 'released' | 'upcoming';

const HOME_REGION = 'US';
const HOME_RELEASE_TYPES = [4, 5];
const HOME_RELEASE_AGE_DAYS = 365;
const CHECK_CONCURRENCY = 6;
const COMING_SOON_DAYS = 60;

// Loose on purpose: Seerr's mapped results differ by type (movie, tv, person, collection).
type ResultLike = {
  id?: number;
  mediaType?: string;
  adult?: boolean;
  originalLanguage?: string;
  releaseDate?: string;
  firstAirDate?: string;
  genreIds?: number[];
  originCountry?: string[];
};

type MovieReader = Pick<TheMovieDb, 'getMovie'>;

/** Seams for tests: how the rules read a film's release dates. */
export const avranaRulesDeps = {
  tmdb: (): MovieReader => new TheMovieDb(),
};

export function avranaRulesActive(req: Request): boolean {
  return (
    process.env.AVRANA_DISCOVER_RULES === 'on' &&
    req.header('X-Api-Key') === undefined &&
    req.header('X-API-User') === undefined
  );
}

/** The "coming soon" window: a US digital release from today to COMING_SOON_DAYS ahead (as Core). */
export function avranaHomeWindow(now = new Date()): {
  releaseDateGte: string;
  releaseDateLte: string;
} {
  return {
    releaseDateGte: homeDay(now),
    releaseDateLte: new Date(now.getTime() + COMING_SOON_DAYS * 86400 * 1000)
      .toISOString()
      .slice(0, 10),
  };
}

/** Today in the US home region's calendar (UTC minus 12 h, as Core's HomeDay). */
function homeDay(now = new Date()): string {
  return new Date(now.getTime() - 12 * 3600 * 1000).toISOString().slice(0, 10);
}

function daysAgo(days: number, now = new Date()): string {
  return new Date(now.getTime() - days * 86400 * 1000)
    .toISOString()
    .slice(0, 10);
}

const isDay = (s?: string): s is string => !!s && /^\d{4}-\d{2}-\d{2}/.test(s);

/** The US digital/disc release days TMDB lists for a film (cached by Seerr's TMDB client). */
async function homeReleaseDays(
  tmdb: MovieReader,
  id: number
): Promise<string[]> {
  const movie = await tmdb.getMovie({ movieId: id });
  const us = movie.release_dates?.results?.find(
    (r) => r.iso_3166_1 === HOME_REGION
  );
  return (us?.release_dates ?? [])
    .filter((d) => HOME_RELEASE_TYPES.includes(d.type) && isDay(d.release_date))
    .map((d) => d.release_date.slice(0, 10));
}

async function keepFilm(
  tmdb: MovieReader,
  r: ResultLike,
  kind: AvranaListKind,
  today: string
): Promise<boolean> {
  if (!r.id) return false;
  const days = await homeReleaseDays(tmdb, r.id);
  if (kind === 'upcoming') return days.length > 0;
  if (days.some((d) => d <= today)) return true;
  return (
    isDay(r.releaseDate) &&
    r.releaseDate.slice(0, 10) <= daysAgo(HOME_RELEASE_AGE_DAYS)
  );
}

function keepShow(r: ResultLike, kind: AvranaListKind, today: string): boolean {
  if (!isDay(r.firstAirDate)) return false;
  return kind === 'upcoming' || r.firstAirDate.slice(0, 10) <= today;
}

/**
 * Drops results that break the rules. People and collections are dropped (Discover rows are films and shows).
 * A film whose release data cannot be read is dropped (fail closed), never the whole list.
 */
export async function avranaDiscoverRules<T>(
  req: Request,
  kind: AvranaListKind,
  results: T[]
): Promise<T[]> {
  if (!avranaRulesActive(req)) return results;
  const today = homeDay();
  const tmdb = avranaRulesDeps.tmdb();
  const keep: boolean[] = new Array(results.length).fill(false);

  const checks = results.map((item, i) => async () => {
    const r = item as unknown as ResultLike;
    if (r.mediaType !== 'movie' && r.mediaType !== 'tv') return;
    if (r.adult || r.originalLanguage !== 'en') return;
    if (r.mediaType === 'tv') {
      const jpAnimation =
        (r.genreIds ?? []).includes(16) &&
        (r.originCountry ?? []).includes('JP');
      keep[i] = !jpAnimation && keepShow(r, kind, today);
      return;
    }
    try {
      keep[i] = await keepFilm(tmdb, r, kind, today);
    } catch (e) {
      logger.debug('Avrana Discover rules: could not read a film, dropped', {
        label: 'API',
        tmdbId: r.id,
        errorMessage: e.message,
      });
    }
  });

  for (let i = 0; i < checks.length; i += CHECK_CONCURRENCY) {
    await Promise.all(checks.slice(i, i + CHECK_CONCURRENCY).map((c) => c()));
  }
  return results.filter((_, i) => keep[i]);
}
