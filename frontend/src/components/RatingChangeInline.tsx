import { formatRating, formatRatingDelta, type RatingChangeLookup } from "../lib/ratings";
import type { RatingChange } from "../types";

interface RatingChangeInlineProps {
  changes: RatingChangeLookup | undefined;
  /** Kennung der Sitzung, zu der die Partie gehoert. */
  sessionId: string | null | undefined;
  userId: number | null | undefined;
  gameType: string;
}

function ChangeRow({ change, label }: { change: RatingChange; label: string }) {
  const tone = change.delta > 0 ? "up" : change.delta < 0 ? "down" : "flat";
  const description = `${label}: ${formatRating(change.oldRating)} auf ${formatRating(change.newRating)}, ${formatRatingDelta(change.delta)}`;

  return (
    <span
      className={`rating-change__row rating-change__row--${tone}`}
      role="img"
      title={description}
      aria-label={description}
    >
      <span className="rating-change__label" aria-hidden="true">
        {label}
      </span>
      <span className="rating-change__value" aria-hidden="true">
        {formatRating(change.oldRating)}
      </span>
      <span className="rating-change__arrow" aria-hidden="true">
        →
      </span>
      <span className="rating-change__value" aria-hidden="true">
        {formatRating(change.newRating)}
      </span>
      <span className="rating-change__delta" aria-hidden="true">
        ({formatRatingDelta(change.delta)})
      </span>
    </span>
  );
}

/**
 * Elo-Verlauf einer Person in einer konkreten Partie: alter Wert, neuer Wert
 * und Vorzeichen. Gespeichert werden die Werte beim Ergebnis, nicht aus dem
 * heutigen Rating berechnet – spaetere Partien aendern diese Anzeige nicht.
 *
 * Fehlt die Sitzung oder die Person im Lookup, wird nichts gerendert. So sehen
 * Zuschauende keine fremden Wertungen, waehrend Mitwirkende beide Seiten der
 * eigenen Partie vergleichen koennen.
 */
export function RatingChangeInline({
  changes,
  sessionId,
  userId,
  gameType,
}: RatingChangeInlineProps) {
  if (!sessionId || userId === null || userId === undefined) return null;
  const pair = changes?.get(sessionId)?.get(userId);
  if (!pair?.game && !pair?.overall) return null;

  return (
    <span className="rating-change">
      {gameType.length > 0 && pair.game ? (
        <ChangeRow change={pair.game} label="Spiel" />
      ) : null}
      {pair.overall ? <ChangeRow change={pair.overall} label="Gesamt" /> : null}
    </span>
  );
}
