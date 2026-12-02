import { formatRating, type RatingLookup } from "../lib/ratings";

interface RatingInlineProps {
  ratings: RatingLookup | undefined;
  userId: number;
  /** Technischer Spielname der Sitzung bzw. Partie. */
  gameType: string;
}

/**
 * Kleine Elo-Anzeige neben einer Person in Sitzungen und Wiedergaben.
 *
 * Fehlt die Person im Lookup, wird nichts gerendert: Das ist bei Spieler:innen
 * der Fall, deren Backend-Antwort nur das eigene Rating enthaelt.
 */
export function RatingInline({ ratings, userId, gameType }: RatingInlineProps) {
  const pair = ratings?.get(userId);
  if (!pair) return null;

  const hasGame = gameType.length > 0;
  const gameValue = hasGame ? pair.game : pair.overall;
  const label = hasGame
    ? `Elo ${formatRating(gameValue)} in ${gameType}, Gesamt ${formatRating(pair.overall)}`
    : `Elo ${formatRating(pair.overall)}`;

  return (
    <span className="rating-inline" role="img" title={label} aria-label={label}>
      <span className="rating-inline__value" aria-hidden="true">
        {formatRating(gameValue)}
      </span>
      <span className="rating-inline__label" aria-hidden="true">
        {hasGame ? "Spiel" : "Elo"}
      </span>
      {hasGame ? (
        <>
          <span className="rating-inline__sep" aria-hidden="true">
            ·
          </span>
          <span className="rating-inline__value rating-inline__value--overall" aria-hidden="true">
            {formatRating(pair.overall)}
          </span>
          <span className="rating-inline__label" aria-hidden="true">
            Gesamt
          </span>
        </>
      ) : null}
    </span>
  );
}
