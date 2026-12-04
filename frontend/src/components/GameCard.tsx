import { Dices, Play } from "lucide-react";

import { formatDateTime, formatDuration } from "../lib/format";
import { summariseMoves } from "../lib/connectFour";
import type { RatingChangeLookup, RatingLookup } from "../lib/ratings";
import { SIDE_LABEL, type GameSession, type RecordedGame, type User } from "../types";
import { GamePreview } from "./GamePreview";
import { RatingChangeInline } from "./RatingChangeInline";
import { RatingInline } from "./RatingInline";
import { Badge } from "./ui";

interface GameCardProps {
  game: RecordedGame;
  /** Sitzung, aus der die Partie stammt – optional, wenn nur der Verlauf zählt. */
  session?: GameSession;
  users: Map<number, User>;
  /** Elo der sichtbaren Personen; das Backend begrenzt die Sichtbarkeit. */
  ratings?: RatingLookup;
  /** Gespeicherte Elo-Aenderung je beendeter Partie. */
  changes?: RatingChangeLookup;
  /** Anzeigename des Spiels, wenn die Karte ausserhalb einer Spielseite steht. */
  gameLabel?: string;
  /** Öffnet die Wiedergabe; fehlt der Callback, entfällt der Knopf. */
  onReplay?: (game: RecordedGame) => void;
}

const WINNER_TONE: Record<RecordedGame["winner"], string> = {
  red: "red",
  yellow: "yellow",
  draw: "draw",
};

function nameOf(users: Map<number, User>, id: number | null): string {
  if (id === null) return "lokal";
  return users.get(id)?.username ?? `#${id}`;
}

function hasVisibleChanges(changes: RatingChangeLookup | undefined, game: RecordedGame): boolean {
  const sessionId = game.sessionId;
  if (!sessionId || !changes) return false;
  return (["red", "yellow"] as const).some((side) => {
    const id = game.players[side];
    return id !== null && changes.get(sessionId)?.has(id) === true;
  });
}

/** Ein abgeschlossener Spielverlauf in der Ergebnishistorie. */
export function GameCard({ game, session, users, ratings, changes, gameLabel, onReplay }: GameCardProps) {
  const counts = summariseMoves(game.moves);
  const label = game.winner === "draw" ? "Unentschieden" : `${SIDE_LABEL[game.winner]} gewinnt`;

  return (
    <li className="card game">
      <GamePreview gameType={game.gameType} moves={game.moves} />

      <div className="game__body">
        <p className="game__headline">
          {gameLabel ? <span className="chip">{gameLabel}</span> : null}
          <Badge tone={WINNER_TONE[game.winner]}>{label}</Badge>
          {game.demo ? <span className="chip chip--demo">Beispiel</span> : null}
          {game.friendly ? <span className="chip chip--friendly">Freundschaftsspiel</span> : null}
        </p>

        <p className="game__players">
          <span className="seat">
            <span className="side__dot side__dot--red" aria-hidden="true" />
            {nameOf(users, game.players.red)}
            {game.players.red !== null ? (
              <RatingInline ratings={ratings} userId={game.players.red} gameType={game.gameType} />
            ) : null}
          </span>
          <span className="session__versus" aria-hidden="true">
            gegen
          </span>
          <span className="seat">
            <span className="side__dot side__dot--yellow" aria-hidden="true" />
            {nameOf(users, game.players.yellow)}
            {game.players.yellow !== null ? (
              <RatingInline ratings={ratings} userId={game.players.yellow} gameType={game.gameType} />
            ) : null}
          </span>
        </p>

        {hasVisibleChanges(changes, game) ? (
          <div className="rating-changes">
            {(["red", "yellow"] as const).map((side) => {
              const id = game.players[side];
              if (id === null) return null;
              return (
                <span className="rating-changes__item" key={side}>
                  <span className={`side__dot side__dot--${side}`} aria-hidden="true" />
                  <span className="rating-changes__name">{nameOf(users, id)}</span>
                  <RatingChangeInline
                    changes={changes}
                    sessionId={game.sessionId}
                    userId={id}
                    gameType={game.gameType}
                  />
                </span>
              );
            })}
          </div>
        ) : null}

        <dl className="game__stats">
          <div>
            <dt>Züge</dt>
            <dd>
              {game.moves.length} · {counts.red}/{counts.yellow}
            </dd>
          </div>
          <div>
            <dt>Dauer</dt>
            <dd>{formatDuration(game.durationMs)}</dd>
          </div>
          <div>
            <dt>Wann</dt>
            <dd>{formatDateTime(game.playedAt)}</dd>
          </div>
          <div>
            <dt>Sitzung</dt>
            <dd>{session ? <code>{session.id}</code> : <span className="muted">direkt gespielt</span>}</dd>
          </div>
        </dl>

        {onReplay ? (
          <div className="game__actions">
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => onReplay(game)}>
              <Play aria-hidden="true" size={15} />
              Nachspielen
            </button>
          </div>
        ) : null}
      </div>

      {session ? (
        <span className="game__link" title={`Sitzung ${session.id}`}>
          <Dices aria-hidden="true" size={15} />
        </span>
      ) : null}
    </li>
  );
}
