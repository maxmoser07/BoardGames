-- =============================================================================
--  BoardGames - Elo-Aenderung je Partie
--
--  Die Ratings in `player_ratings` zeigen nur den aktuellen Stand. Wer nach
--  einer Partie wissen will, wie viel jemand gewonnen oder verloren hat,
--  braucht den Stand *vor* und *nach* genau dieser Partie. Die Werte werden
--  deshalb im selben Transaction-Schritt geschrieben, in dem auch das Rating
--  fortgeschrieben wird.
--
--  Pro Sitzung und Person gibt es zwei Zeilen: die spielspezifische Wertung
--  und das Gesamtrating (`game_type = ''`). `delta` ist die tatsaechliche
--  Aenderung nach dem Clamp auf 100..4000 - bei Grenzwerten kann sie kleiner
--  sein als der reine Elo-Rechenwert.
-- =============================================================================

CREATE TABLE rating_changes (
    session_id  BIGINT UNSIGNED NOT NULL,
    user_id     BIGINT UNSIGNED NOT NULL,
    game_type   VARCHAR(64) NOT NULL DEFAULT '',
    old_rating  INT NOT NULL,
    new_rating  INT NOT NULL,
    delta       INT NOT NULL,
    created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (session_id, user_id, game_type),
    CONSTRAINT fk_rating_change_session
        FOREIGN KEY (session_id) REFERENCES game_sessions(id) ON DELETE CASCADE,
    CONSTRAINT fk_rating_change_user
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;
