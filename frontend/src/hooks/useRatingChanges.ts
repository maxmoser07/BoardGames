import { api } from "../lib/api";
import { buildRatingChangeLookup, type RatingChangeLookup } from "../lib/ratings";
import { useLiveData } from "./useLiveData";

/**
 * Laedt die Elo-Aenderungen der beendeten Partien.
 *
 * Die Sichtbarkeit liegt beim Backend: Spieler:innen erhalten nur die
 * Aenderungen aus Sitzungen, an denen sie selbst teilgenommen haben – und dort
 * beide Plaetze. Hosts und Admins sehen alle. Die Oberflaeche braucht deshalb
 * keine Rollenpruefung, sondern nur die gelieferten Zeilen nach Sitzung und
 * Person zu ordnen.
 */
export function useRatingChanges() {
  return useLiveData<RatingChangeLookup>(async () =>
    buildRatingChangeLookup(await api.getRatingChanges()),
  );
}
