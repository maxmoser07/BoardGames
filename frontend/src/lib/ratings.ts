/** Reine Ableitungen rund um die Spieler-Ratings (ohne API-Zugriff). */

import type { PlayerRating, RatingChange } from "../types";

export const DEFAULT_RATING = 1000;

export type RatingTier = "bronze" | "silver" | "gold" | "platinum";

export const RATING_TIER_LABEL: Record<RatingTier, string> = {
  bronze: "Bronze",
  silver: "Silber",
  gold: "Gold",
  platinum: "Platin",
};

/** Grobe Einordnung fuer die Badge-Farbe in der Rangliste. */
export function ratingTier(rating: number): RatingTier {
  if (rating >= 1600) return "platinum";
  if (rating >= 1400) return "gold";
  if (rating >= 1200) return "silver";
  return "bronze";
}

/** Siegquote in Prozent; 0, solange noch keine Partie gespielt wurde. */
export function winRate(row: Pick<PlayerRating, "wins" | "gamesPlayed">): number {
  if (row.gamesPlayed <= 0) return 0;
  return Math.round((row.wins / row.gamesPlayed) * 100);
}

/** Rangliste: hoehere Zahl zuerst, bei Gleichstand mehr Partien, dann Name. */
export function rankRatings(rows: readonly PlayerRating[]): PlayerRating[] {
  return [...rows].sort(
    (a, b) =>
      b.rating - a.rating ||
      b.gamesPlayed - a.gamesPlayed ||
      a.username.localeCompare(b.username, "de"),
  );
}

export function formatRating(rating: number): string {
  return new Intl.NumberFormat("de-DE").format(Math.round(rating));
}

/** Beide Elo-Werte einer Person, wie sie in Sitzungen und Verläufen gezeigt werden. */
export interface RatingPair {
  /** Gesamtwertung (`player_ratings.game_type = ''`). */
  overall: number;
  /** Wertung des konkreten Spiels; ohne Eintrag bleibt der Standardwert. */
  game: number;
}

/** Ratings nach Benutzer-ID. Fehlende IDs bedeuten: nicht sichtbar bzw. nicht geladen. */
export type RatingLookup = Map<number, RatingPair>;

/**
 * Fasst die Antworten von `GET /ratings` und `GET /ratings?game=…` zusammen.
 * Das Backend liefert fuer fehlende Zeilen bereits den Standardwert und – fuer
 * Spieler:innen – nur die eigene Zeile; hier wird lediglich pro Person das
 * Spiel-Rating neben dem Gesamtrating einsortiert.
 */
export function buildRatingLookup(rows: readonly PlayerRating[]): RatingLookup {
  const lookup: RatingLookup = new Map();
  for (const row of rows) {
    const pair = lookup.get(row.userId) ?? { overall: DEFAULT_RATING, game: DEFAULT_RATING };
    if (row.gameType === "") pair.overall = row.rating;
    else pair.game = row.rating;
    lookup.set(row.userId, pair);
  }
  return lookup;
}

/** Die beiden Aenderungen einer Person in einer Partie. */
export interface RatingChangePair {
  overall?: RatingChange;
  game?: RatingChange;
}

/** Elo-Aenderungen, zuerst nach Sitzungs-, dann nach Benutzerkennung. */
export type RatingChangeLookup = Map<string, Map<number, RatingChangePair>>;

export function buildRatingChangeLookup(rows: readonly RatingChange[]): RatingChangeLookup {
  const lookup: RatingChangeLookup = new Map();
  for (const row of rows) {
    let byUser = lookup.get(row.sessionId);
    if (!byUser) {
      byUser = new Map();
      lookup.set(row.sessionId, byUser);
    }
    const pair = byUser.get(row.userId) ?? {};
    if (row.gameType === "") pair.overall = row;
    else pair.game = row;
    byUser.set(row.userId, pair);
  }
  return lookup;
}

/** Vorzeichenbehaftete Aenderung, z. B. `+16`, `-16` oder `±0`. */
export function formatRatingDelta(delta: number): string {
  if (delta > 0) return `+${formatRating(delta)}`;
  if (delta < 0) return `-${formatRating(Math.abs(delta))}`;
  return "±0";
}
