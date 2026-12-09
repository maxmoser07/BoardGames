import { api } from "../lib/api";
import { buildRatingLookup, type RatingLookup } from "../lib/ratings";
import { useLiveData } from "./useLiveData";

/**
 * Laedt Gesamt- und Spielelo fuer die Personen, die eine Ansicht zeigt.
 *
 * `GET /api/ratings` liefert allen angemeldeten Rollen die ganze Rangliste.
 * Deshalb reicht hier ein einheitlicher Abruf pro Spielart – eine zusaetzliche
 * Freigabepruefung in der Oberflaeche waere nur eine Kopie der Serverregel.
 */
export function useSessionRatings(gameTypes: readonly string[]) {
  return useLiveData<RatingLookup>(async () => {
    const types = [...new Set(gameTypes.filter((name) => name.length > 0))].sort();
    const batches = await Promise.all([
      api.getRatings(),
      ...types.map((name) => api.getRatings(name)),
    ]);
    return buildRatingLookup(batches.flat());
  });
}
