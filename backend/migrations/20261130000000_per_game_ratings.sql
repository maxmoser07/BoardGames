-- =============================================================================
--  BoardGames - getrennte Ratings je Spiel
--
--  Bisher hatte jede Person genau eine Rating-Zeile. Diese Migration fuegt
--  eine Spalte `game_type` hinzu, sodass pro Konto und Spiel eine eigene
--  Elo-Zeile existiert.
--
--  Das Gesamtrating bleibt erhalten und liegt in der Zeile mit
--  `game_type = ''` (leerer String). Jede Partie aktualisiert BEIDE: die
--  spielspezifische Zeile und die Sammelzeile. So sieht die Oberflaeche
--  weiterhin ein Gesamt-Rating und zusaetzlich eine Aufschluesselung je Spiel.
--
--  `rating_resets` bekommt ebenfalls ein `game_type`, damit ein Reset
--  protokolliert, welches Spiel (oder das Gesamtrating) zurueckgesetzt wurde.
-- =============================================================================

ALTER TABLE player_ratings
    ADD COLUMN game_type VARCHAR(64) NOT NULL DEFAULT '' AFTER user_id;

-- Bestehende Zeilen sind das Gesamtrating (game_type = '').
-- Primaerschluessel auf (user_id, game_type) umstellen.
ALTER TABLE player_ratings
    DROP PRIMARY KEY,
    ADD PRIMARY KEY (user_id, game_type);

ALTER TABLE rating_resets
    ADD COLUMN game_type VARCHAR(64) NOT NULL DEFAULT '' AFTER user_id;