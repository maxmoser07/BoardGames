import { useEffect, useState } from "react";
import { Ban, Flag, Handshake, History, LayoutGrid, Pause, Play, RotateCcw, Trophy } from "lucide-react";

import ConnectFourGame from "./ConnectFourGame";
import { GameBoard } from "./games/GameBoard";
import { GamePreview } from "./components/GamePreview";
import { Logo } from "./components/Logo";
import { RatingChangeInline } from "./components/RatingChangeInline";
import { RatingInline } from "./components/RatingInline";
import { ReportPlayer } from "./components/ReportPlayer";
import { Avatar, Badge, Notice, Spinner } from "./components/ui";
import { useLiveData } from "./hooks/useLiveData";
import { useNow } from "./hooks/useNow";
import { usePausedTime } from "./hooks/usePausedTime";
import { useRatingChanges } from "./hooks/useRatingChanges";
import { useSessionRatings } from "./hooks/useSessionRatings";
import { ApiError, api } from "./lib/api";
import { useAuth } from "./lib/auth";
import { formatDateTime, formatDuration } from "./lib/format";
import { findGameType, usesClassicConnectFour } from "./lib/gameTypes";
import { installGameResultEndpoint } from "./lib/gameResultEndpoint";
import type { RatingChangeLookup, RatingLookup } from "./lib/ratings";
import {
  canManageSession,
  canOpenSession,
  canReportPlayer,
  canSurrenderSeat,
} from "./lib/permissions";
import { useNavigate, windowPath } from "./router";
import {
  SIDE_LABEL,
  opponent,
  outcomeLabel,
  playedMs,
  sessionStatus,
  statusLabel,
  type GameSession,
  type GameType,
  type RecordedGame,
  type Side,
  type User,
  type UserRole,
} from "./types";

interface Props {
  sessionId: string;
}

const STATUS_TONE: Record<ReturnType<typeof sessionStatus>, string> = {
  running: "live",
  paused: "paused",
  finished: "done",
  aborted: "stopped",
};

function nameOf(users: Map<number, User>, id: number): string {
  return users.get(id)?.username ?? `#${id}`;
}

function hasRatingChanges(changes: RatingChangeLookup | undefined, session: GameSession): boolean {
  if (!changes) return false;
  return (["red", "yellow"] as const).some((side) => {
    const id = session.players[side];
    return id !== 0 && changes.get(session.id)?.has(id) === true;
  });
}

/**
 * Spielfeld-Fenster, geöffnet als Pop-up unter `/:spiel/:id`.
 *
 * Die Komponente wird vom Router mit `key={sessionId}` eingebunden, damit ein
 * Wechsel zu einer anderen Sitzung (Neue Partie) den Brettzustand neu aufbaut.
 */
export const GameSessionWindow: React.FC<Props> = ({ sessionId }) => {
  const users = useLiveData(() => api.getUsers());
  const session = useLiveData(() => api.getSession(sessionId));
  const gameTypes = useLiveData(() => api.getGameTypes());
  const navigate = useNavigate();
  const { user } = useAuth();

  const userMap = new Map((users.data ?? []).map((user) => [user.id, user]));
  const loaded = session.data ?? null;
  const ratings = useSessionRatings(loaded ? [loaded.gameType] : []);
  const gameType =
    (gameTypes.data ?? []).find((game) => game.name === loaded?.gameType) ??
    findGameType(loaded?.gameType ?? "");

  return (
    <div className="window">
      <header className="window__header">
        <div className="window__brand">
          <Logo size={24} />
          <div>
            <p className="window__title">{gameType?.displayName ?? "Spielfeld"}</p>
            <p className="window__subtitle">
              Sitzung <code>{sessionId}</code>
            </p>
          </div>
        </div>
        {loaded ? (
          <div className="window__badges">
            {loaded.friendly ? (
              <span className="chip chip--friendly">
                <Handshake aria-hidden="true" size={12} />
                Freundschaftsspiel
              </span>
            ) : null}
            <Badge tone={STATUS_TONE[sessionStatus(loaded)]}>
              {sessionStatus(loaded) === "running" ? <span className="pulse" aria-hidden="true" /> : null}
              {sessionStatus(loaded) === "paused" ? <Pause aria-hidden="true" size={12} /> : null}
              {statusLabel(sessionStatus(loaded))}
            </Badge>
          </div>
        ) : null}
      </header>

      <main className="window__main">
        {session.loading ? (
          <div className="window__center">
            <Spinner label="Sitzung wird geladen …" />
          </div>
        ) : session.error ? (
          <Notice tone="danger" title="Sitzung konnte nicht geladen werden">
            {session.error}
          </Notice>
        ) : !loaded ? (
          <Notice
            tone="warn"
            title={`Sitzung ${sessionId} ist unbekannt`}
            action={
              <button type="button" className="btn btn--sm btn--primary" onClick={() => navigate("/")}>
                Zur Übersicht
              </button>
            }
          >
            Sitzung <code>{sessionId}</code> gibt es nicht (mehr). Vielleicht wurde sie
            entfernt, oder die Adresse stammt aus einem anderen System.
          </Notice>
        ) : !canOpenSession(user?.role, user?.id, loaded) ? (
          <Notice
            tone="warn"
            title="Kein Zugriff auf diese Sitzung"
            action={
              <button type="button" className="btn btn--sm btn--primary" onClick={() => navigate("/")}>
                Zum Katalog
              </button>
            }
          >
            Das Brett gehört zu einem anderen Konto. Nur die beiden Mitwirkenden, der Host und Admins
            dürfen es öffnen.
          </Notice>
        ) : (
          <SessionBody
            session={loaded}
            gameType={gameType}
            users={userMap}
            ratings={ratings.data}
            role={user?.role}
            userId={user?.id}
          />
        )}
      </main>
    </div>
  );
};

interface SessionBodyProps {
  session: GameSession;
  gameType: GameType | undefined;
  users: Map<number, User>;
  ratings: RatingLookup | undefined;
  role: UserRole | undefined;
  userId: number | undefined;
}

/**
 * Brett plus Sitzungsverwaltung. Solange die Sitzung läuft, steuert das Brett
 * des jeweiligen Spiels die Partie (Vier Gewinnt weiter über `ConnectFourGame`
 * und den eingefrorenen `useConnectFour`); sobald die Sitzung einen Ausgang
 * hat, zeigt das Fenster das Endergebnis.
 */
function SessionBody({ session, gameType, users, ratings, role, userId }: SessionBodyProps) {
  const games = useLiveData(() => api.listGames());
  const ratingChanges = useRatingChanges();
  const navigate = useNavigate();
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const canManage = canManageSession(role, userId, session);
  const canSurrender = (["red", "yellow"] as const).filter((side) =>
    canSurrenderSeat(role, userId, session.players[side]),
  );

  const open = session.outcome === null;
  const paused = session.pausedAt !== null;
  const running = open && !paused;
  const game: RecordedGame | undefined = (games.data ?? []).find((candidate) => candidate.id === session.gameId);
  const now = useNow(running ? 1000 : 60_000);

  // Pausen, die vor diesem Fenster liefen, kennt nur die Datenbank. Die Brücke
  // braucht sie, um beim Speichern die echte Spielzeit zu berechnen.
  const pausedTotal = usePausedTime(session, now);

  // `useConnectFour` meldet das fertige Spiel per POST an
  // /api/connect-four/games. Die Brücke ergänzt Sitzungs-Id und Spielzeit, der
  // Auftrag landet in der Datenbank.
  useEffect(
    () =>
      installGameResultEndpoint({
        sessionId: session.id,
        players: { ...session.players },
        startedAt: Date.parse(session.createdAt),
        pausedMs: pausedTotal,
        friendly: session.friendly ?? false,
      }),
    [session.id, session.createdAt, session.players, session.friendly, pausedTotal],
  );

  async function run(action: () => Promise<unknown>, failure: string): Promise<void> {
    setBusy(true);
    try {
      await action();
      setFeedback(null);
    } catch (cause) {
      setFeedback(cause instanceof ApiError ? cause.message : failure);
    } finally {
      setBusy(false);
    }
  }

  const handlePause = () => {
    void run(() => api.pauseSession(session.id), "Sitzung konnte nicht pausiert werden.");
  };

  const handleResume = () => {
    void run(() => api.resumeSession(session.id), "Sitzung konnte nicht fortgesetzt werden.");
  };

  const handleAbort = () => {
    if (window.confirm(`Sitzung ${session.id} beenden?`)) {
      void run(() => api.abortSession(session.id), "Sitzung konnte nicht beendet werden.");
    }
  };

  const handleSurrender = (side: Side) => {
    const userId = session.players[side];
    if (window.confirm(`${nameOf(users, userId)} gibt auf – ${SIDE_LABEL[opponent(side)]} gewinnt. Fortfahren?`)) {
      void run(() => api.surrenderSession(session.id, userId), "Aufgabe konnte nicht registriert werden.");
    }
  };

  const handleRematch = () => {
    if (!canManage) return;
    void run(async () => {
      const next = await api.createSession({
        gameType: session.gameType,
        hostId: session.hostId,
        players: { ...session.players },
        friendly: session.friendly ?? false,
      });
      const path = windowPath(session.gameType, next.id);
      if (path) navigate(path);
    }, "Neue Sitzung konnte nicht angelegt werden.");
  };

  const elapsed = playedMs(session, now);

  return (
    <>
      <section className="window__players" aria-label="Teilnehmende">
        {(["red", "yellow"] as const).map((side) => {
          const user = users.get(session.players[side]);
          return (
            <div className={`player player--${side}`} key={side}>
              {user ? <Avatar user={user} /> : <span className="avatar">?</span>}
              <div>
                <p className="player__name">{nameOf(users, session.players[side])}</p>
                <p className="player__player-side">
                  <span className={`side__dot side__dot--${side}`} aria-hidden="true" />
                  {SIDE_LABEL[side]} · {side === "red" ? "beginnt" : "antwortet"}
                </p>
                <RatingInline ratings={ratings} userId={session.players[side]} gameType={session.gameType} />
              </div>
            </div>
          );
        })}
      </section>

      {session.friendly ? (
        <Notice tone="info" title="Freundschaftsspiel">
          Diese Partie wird gespeichert, ändert aber keine Wertung.
        </Notice>
      ) : null}

      {/* Melden ist nur fuer die beiden Mitwirkenden gedacht; Admins haben
          ihre eigene Verwaltungsansicht. Die Meldung haengt an dieser Sitzung. */}
      {userId !== undefined && canReportPlayer(userId, session) ? (
        <ReportPlayer session={session} users={users} reporterId={userId} />
      ) : null}

      {feedback ? <Notice tone="danger">{feedback}</Notice> : null}

      {/* Das Brett gehört zur offenen Sitzung. Ist sie beendet, zeigt
          `ResultPanel` stattdessen die Endposition – sonst stünden hier Brett
          (inkl. „New Game“) und Ergebnis nebeneinander. */}
      {open ? (
        <>
          {paused ? (
            <Notice tone="warn" title="Sitzung pausiert">
              Das Brett ist gesperrt, bis sie fortgesetzt wird. Die Spielzeit läuft nicht weiter.
            </Notice>
          ) : (
            <p className="window__hint">
              Beide Personen spielen abwechselnd in diesem Fenster · läuft seit{" "}
              <strong>{formatDuration(elapsed)}</strong>
            </p>
          )}

          {/* `ConnectFourGame` kennt weder Pause noch Sperre, und der
              Brettzustand liegt im eingefrorenen `useConnectFour`. Deshalb
              bleibt das Brett eingebunden – sonst ginge der Spielstand verloren
              – und wird von außen gesperrt:
              `inert` nimmt Tastatur- und Zeigereingaben vollständig zurück
              (die Zellen sind echte Buttons, ein Blende allein genügt nicht),
              die Deckschicht macht den Zustand sichtbar. */}
          <div className="board" data-paused={paused}>
            <div className="board__panel" inert={paused || undefined}>
              {gameType && usesClassicConnectFour(gameType) ? (
                <ConnectFourGame key={session.id} />
              ) : gameType ? (
                <GameBoard
                  key={session.id}
                  game={gameType}
                  context={{
                    gameType: session.gameType,
                    sessionId: session.id,
                    players: session.players,
                    startedAt: Date.parse(session.createdAt),
                    pausedMs: pausedTotal,
                    paused,
                    friendly: session.friendly ?? false,
                  }}
                />
              ) : (
                <Notice tone="warn" title="Kein Brett">
                  Für <code>{session.gameType}</code> ist keine Spiellogik hinterlegt.
                </Notice>
              )}
            </div>
            {paused ? (
              <div className="board__veil" aria-hidden="true">
                <span className="board__veil-label">
                  <Pause size={15} />
                  Pausiert
                </span>
              </div>
            ) : null}
          </div>

          {canManage || canSurrender.length > 0 ? (
            <div className="window__controls">
              {canManage ? (
                <>
                  {paused ? (
                    <button type="button" className="btn btn--primary btn--sm" onClick={handleResume} disabled={busy}>
                      <Play aria-hidden="true" size={15} />
                      Fortsetzen
                    </button>
                  ) : (
                    <button type="button" className="btn btn--ghost btn--sm" onClick={handlePause} disabled={busy}>
                      <Pause aria-hidden="true" size={15} />
                      Pausieren
                    </button>
                  )}

                  <button type="button" className="btn btn--danger-ghost btn--sm" onClick={handleAbort} disabled={busy}>
                    <Ban aria-hidden="true" size={15} />
                    Sitzung beenden
                  </button>
                </>
              ) : null}

              {canSurrender.map((side) => (
                <button
                  key={side}
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => handleSurrender(side)}
                  disabled={busy}
                >
                  <Flag aria-hidden="true" size={15} />
                  {SIDE_LABEL[side]} gibt auf
                </button>
              ))}
            </div>
          ) : null}
        </>
      ) : (
        <ResultPanel
          session={session}
          game={game}
          users={users}
          changes={ratingChanges.data}
          elapsed={elapsed}
          busy={busy}
          canRematch={canManage}
          onRematch={handleRematch}
          onReplay={game ? () => navigate(`/replays/${game.id}`) : undefined}
          onBack={() => navigate("/")}
        />
      )}
    </>
  );
}

interface ResultPanelProps {
  session: GameSession;
  game: RecordedGame | undefined;
  users: Map<number, User>;
  changes: RatingChangeLookup | undefined;
  elapsed: number;
  busy: boolean;
  canRematch: boolean;
  onRematch: () => void;
  onReplay?: () => void;
  onBack: () => void;
}

function ResultPanel({
  session,
  game,
  users,
  changes,
  elapsed,
  busy,
  canRematch,
  onRematch,
  onReplay,
  onBack,
}: ResultPanelProps) {
  return (
    <section className="result" aria-label="Ergebnis">
      <p className="result__headline">
        <Trophy aria-hidden="true" size={18} />
        {outcomeLabel(session.outcome ?? "draw")}
        {session.friendly ? <span className="chip chip--friendly">Freundschaftsspiel</span> : null}
      </p>

      <div className="result__body">
        {game ? (
          <GamePreview gameType={session.gameType} moves={game.moves} size="md" />
        ) : (
          <p className="result__note">
            {session.abortReason === "surrender" && session.surrenderedBy !== null
              ? `${nameOf(users, session.surrenderedBy)} hat aufgegeben.`
              : "Die Sitzung wurde beendet, bevor eine Partie abgeschlossen war."}
          </p>
        )}

        <dl className="result__stats">
          <div>
            <dt>Gestartet</dt>
            <dd>{formatDateTime(session.createdAt)}</dd>
          </div>
          <div>
            <dt>Dauer</dt>
            <dd>{formatDuration(elapsed)}</dd>
          </div>
          {game ? (
            <div>
              <dt>Züge</dt>
              <dd>{game.moves.length}</dd>
            </div>
          ) : null}
        </dl>
      </div>

      {hasRatingChanges(changes, session) ? (
        <div className="rating-changes rating-changes--result">
          {(["red", "yellow"] as const).map((side) => {
            const id = session.players[side];
            if (id === 0) return null;
            return (
              <span className="rating-changes__item" key={side}>
                <span className={`side__dot side__dot--${side}`} aria-hidden="true" />
                <span className="rating-changes__name">{nameOf(users, id)}</span>
                <RatingChangeInline
                  changes={changes}
                  sessionId={session.id}
                  userId={id}
                  gameType={session.gameType}
                />
              </span>
            );
          })}
        </div>
      ) : null}

      <div className="result__actions">
        {canRematch ? (
          <button type="button" className="btn btn--primary btn--sm" onClick={onRematch} disabled={busy}>
            <RotateCcw aria-hidden="true" size={15} />
            Neue Partie
          </button>
        ) : null}
        {onReplay ? (
          <button type="button" className="btn btn--ghost btn--sm" onClick={onReplay}>
            <History aria-hidden="true" size={15} />
            Verlauf nachspielen
          </button>
        ) : null}
        <button type="button" className="btn btn--ghost btn--sm" onClick={onBack}>
          <LayoutGrid aria-hidden="true" size={15} />
          Zur Übersicht
        </button>
      </div>
    </section>
  );
}

export default GameSessionWindow;
