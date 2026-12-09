import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, SyntheticEvent } from "react";
import {
  Camera,
  CameraOff,
  CheckCircle2,
  Crosshair,
  RefreshCw,
  RotateCcw,
  Save,
  Trophy,
} from "lucide-react";

import { AppShell } from "./components/AppShell";
import { Badge, EmptyState, Notice, Spinner } from "./components/ui";
import { useCameraMoveTracker } from "./hooks/useCameraMoveTracker";
import { ApiError, api } from "./lib/api";
import {
  cellCenter,
  cellSizeAt,
  cornersFromRect,
  createHomography,
  describeRgb,
  flipCorners,
  rgbToHex,
  rgbToHsv,
  scaleCorners,
  TicTacToeDetector,
  estimateTicTacToeOdds,
  toTicTacToeMoves,
  boardStateToTicTacToe,
  ticTacToeToBoardState,
} from "./lib/camera";
import type { BoardCorners, BoardState, Point, Rgb, Side } from "./lib/camera";
import { ticTacToeWinner, ticTacToeMove } from "./games/logic/tictactoe";
import { useNavigate } from "./router";
import "./CameraView.css";

const BOARD_LAYOUT = { rows: 3, cols: 3 };

const INITIAL_CORNERS = cornersFromRect({ x: 0, y: 0, width: 1, height: 1 });

const CORNER_HANDLES = [
  { key: "topLeft", label: "Oben links" },
  { key: "topRight", label: "Oben rechts" },
  { key: "bottomRight", label: "Unten rechts" },
  { key: "bottomLeft", label: "Unten links" },
] as const;

type CornerKey = (typeof CORNER_HANDLES)[number]["key"];

type Tone = "red" | "yellow" | "green";

interface SideDisplay {
  label: string;
  tone: Tone;
  color: string | null;
}

const FALLBACK_SIDES: Record<Side, SideDisplay> = {
  red: { label: "Rot (X)", tone: "red", color: null },
  yellow: { label: "Gelb (O)", tone: "yellow", color: null },
};

function toneForRgb(rgb: Rgb): Tone {
  const { h, s, v } = rgbToHsv(rgb);
  if (s < 0.2 || v < 0.12) return "green";
  if (h < 40 || h >= 330) return "red";
  if (h < 85) return "yellow";
  return "green";
}

function sideDisplayFor(side: Side, rgb: Rgb | null): SideDisplay {
  if (rgb === null) return FALLBACK_SIDES[side];
  return {
    label: describeRgb(rgb),
    tone: toneForRgb(rgb),
    color: rgbToHex(rgb),
  };
}

function chipBackground(color: string): string {
  return (
    `radial-gradient(circle at 34% 28%, ` +
    `color-mix(in srgb, ${color} 55%, #fff) 0%, ` +
    `${color} 55%, ` +
    `color-mix(in srgb, ${color} 78%, #000) 100%)`
  );
}

function toneColor(tone: Tone): string {
  if (tone === "red") return "#e0444b";
  if (tone === "yellow") return "#e8a417";
  return "#2fbf62";
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function defaultCorners(width: number, height: number): BoardCorners {
  const aspect = BOARD_LAYOUT.cols / BOARD_LAYOUT.rows;
  let boardWidth = width * 0.72;
  let boardHeight = boardWidth / aspect;

  if (boardHeight > height * 0.82) {
    boardHeight = height * 0.82;
    boardWidth = boardHeight * aspect;
  }

  return cornersFromRect({
    x: (width - boardWidth) / 2,
    y: (height - boardHeight) / 2,
    width: boardWidth,
    height: boardHeight,
  });
}

function isEmptyBoard(board: BoardState): boolean {
  return board.every((line) => line.every((cell) => cell === null));
}

const TicTacToeCameraView: React.FC = () => {
  const navigate = useNavigate();
  const {
    videoRef,
    status,
    error,
    board,
    moves,
    observation,
    frames,
    lastUpdateAt,
    start,
    stop,
    tick,
    resetTracker,
  } = useCameraMoveTracker({
    calibration: INITIAL_CORNERS,
    layout: BOARD_LAYOUT,
    detection: {
      detector: (corners) => new TicTacToeDetector(corners),
    },
    intervalMs: 400,
  });

  const [calibrating, setCalibrating] = useState<boolean>(true);
  const [corners, setCorners] = useState<BoardCorners>(INITIAL_CORNERS);
  const [dragging, setDragging] = useState<CornerKey | null>(null);
  const [streamActive, setStreamActive] = useState<boolean>(false);
  const [startBoard, setStartBoard] = useState<BoardState | null>(null);
  const [saving, setSaving] = useState<boolean>(false);
  const [saved, setSaved] = useState<boolean>(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [aiMove, setAiMove] = useState<number | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const activeVideoRef = useRef<HTMLVideoElement>(null);

  const tttBoard = useMemo(() => boardStateToTicTacToe(board), [board]);
  const winner = useMemo(() => ticTacToeWinner(tttBoard), [tttBoard]);
  const currentTurn: Side = useMemo(() => {
    const redCount = tttBoard.filter((c) => c === "red").length;
    const yellowCount = tttBoard.filter((c) => c === "yellow").length;
    return redCount <= yellowCount ? "red" : "yellow";
  }, [tttBoard]);

  const odds = useMemo(() => estimateTicTacToeOdds(tttBoard, currentTurn), [tttBoard, currentTurn]);

  const labels = useMemo(() => {
    const palette = observation?.palette;
    const redDisp = sideDisplayFor("red", palette?.sides.red ?? null);
    const yellowDisp = sideDisplayFor("yellow", palette?.sides.yellow ?? null);
    return {
      red: redDisp.label,
      yellow: yellowDisp.label,
    };
  }, [observation]);

  const tones = useMemo(() => {
    const palette = observation?.palette;
    const redDisp = sideDisplayFor("red", palette?.sides.red ?? null);
    const yellowDisp = sideDisplayFor("yellow", palette?.sides.yellow ?? null);
    return {
      red: redDisp.tone,
      yellow: yellowDisp.tone,
    };
  }, [observation]);

  const sideColors = useMemo(() => {
    const palette = observation?.palette;
    const redDisp = sideDisplayFor("red", palette?.sides.red ?? null);
    const yellowDisp = sideDisplayFor("yellow", palette?.sides.yellow ?? null);
    return {
      red: redDisp.color ?? undefined,
      yellow: yellowDisp.color ?? undefined,
    };
  }, [observation]);

  const handleStart = useCallback(async () => {
    setSaveError(null);
    setSaved(false);
    const video = activeVideoRef.current;
    if (!video) return;

    await start(video, {
      calibration: corners,
      onMove: (move) => {
        if (startBoard === null && isEmptyBoard(board)) {
          setStartBoard(board.map((line) => [...line]));
        }
      },
    });
    setStreamActive(true);
    setCalibrating(false);
  }, [start, corners, startBoard, board]);

  const handleStop = useCallback(() => {
    stop();
    setStreamActive(false);
  }, [stop]);

  const handleResetBoard = useCallback(() => {
    resetTracker();
    setStartBoard(null);
    setSaved(false);
    setSaveError(null);
    setAiMove(null);
  }, [resetTracker]);

  const handleRecalibrate = useCallback(() => {
    const video = activeVideoRef.current;
    if (video && video.videoWidth > 0) {
      const def = defaultCorners(video.videoWidth, video.videoHeight);
      setCorners(def);
      resetTracker(def);
    }
    setCalibrating(true);
  }, [resetTracker]);

  const handleVideoLoaded = useCallback((event: SyntheticEvent<HTMLVideoElement>) => {
    const video = event.currentTarget;
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      const def = defaultCorners(video.videoWidth, video.videoHeight);
      setCorners(def);
    }
  }, []);

  const handlePointerDown = useCallback((key: CornerKey) => (event: ReactPointerEvent) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(key);
  }, []);

  const handlePointerMove = useCallback((event: ReactPointerEvent) => {
    if (!dragging || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    const x = clamp((event.clientX - rect.left) / rect.width, 0.05, 0.95);
    const y = clamp((event.clientY - rect.top) / rect.height, 0.05, 0.95);

    setCorners((current) => {
      const next = { ...current, [dragging]: { x, y } };
      if (streamActive) {
        resetTracker(next);
      }
      return next;
    });
  }, [dragging, streamActive, resetTracker]);

  const handlePointerUp = useCallback((event: ReactPointerEvent) => {
    if (dragging) {
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {}
      setDragging(null);
    }
  }, [dragging]);

  const handleSaveGame = useCallback(async () => {
    if (moves.length === 0 || saving) return;
    setSaving(true);
    setSaveError(null);

    try {
      const tttMoves = toTicTacToeMoves(moves);
      await api.recordTicTacToeGame({
        moves: tttMoves,
        winner: winner === "draw" ? "draw" : winner,
      });
      setSaved(true);
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : "Partie konnte nicht gespeichert werden.");
    } finally {
      setSaving(false);
    }
  }, [moves, winner, saving]);

  const homography = useMemo(() => createHomography(corners, BOARD_LAYOUT), [corners]);

  return (
    <AppShell>
      <div className="camera-view container">
        <header className="camera-view__head">
          <div>
            <div className="camera-view__badge-row">
              <Badge tone="indigo">Tic Tac Toe</Badge>
              <Badge tone={status === "running" ? "green" : "neutral"}>
                {status === "running" ? "Kamera aktiv" : status === "starting" ? "Startet..." : "Bereit"}
              </Badge>
            </div>
            <h1 className="camera-view__title">Kameraerkennung &amp; KI-Analyse</h1>
            <p className="camera-view__subtitle">
              Platziere das 3x3-Brett im Bild, verfolge die Züge und erhalte KI-Empfehlungen in Echtzeit.
            </p>
          </div>

        <div className="camera-head__actions" style={{ display: "flex", gap: "0.75rem", alignItems: "center" }}>
          <select
            className="input"
            style={{ width: "auto", minWidth: "160px" }}
            value="tictactoe"
            onChange={(e) => {
              if (e.target.value === "connect-four") navigate("/camera");
            }}
            aria-label="Spiel für Kamera auswählen"
          >
            <option value="connect-four">Vier Gewinnt (6x7)</option>
            <option value="tictactoe">Tic Tac Toe (3x3)</option>
          </select>
          {streamActive ? (
              <button type="button" className="btn btn--danger btn--sm" onClick={handleStop}>
                <CameraOff aria-hidden="true" size={15} />
                Kamera stoppen
              </button>
            ) : (
              <button type="button" className="btn btn--primary btn--sm" onClick={handleStart}>
                <Camera aria-hidden="true" size={15} />
                Kamera starten
              </button>
            )}
          </div>
        </header>

        {error ? <Notice tone="error">{error}</Notice> : null}

        <div className="camera-view__grid">
          <section className="card camera-viewport">
            <div
              className={`camera-viewport__stage${calibrating ? " camera-viewport__stage--calibrating" : ""}`}
              ref={containerRef}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
            >
              <video
                ref={(node) => {
                  (videoRef as React.MutableRefObject<HTMLVideoElement | null>).current = node;
                  (activeVideoRef as React.MutableRefObject<HTMLVideoElement | null>).current = node;
                }}
                className="camera-viewport__video"
                playsInline
                muted
                autoPlay
                onLoadedMetadata={handleVideoLoaded}
              />

              <svg className="camera-viewport__overlay" viewBox="0 0 1 1" preserveAspectRatio="none">
                <defs>
                  <linearGradient id="ttt-grid-line" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="#6366f1" stopOpacity="0.8" />
                    <stop offset="100%" stopColor="#a855f7" stopOpacity="0.8" />
                  </linearGradient>
                </defs>

                <polygon
                  points={`
                    ${corners.topLeft.x},${corners.topLeft.y}
                    ${corners.topRight.x},${corners.topRight.y}
                    ${corners.bottomRight.x},${corners.bottomRight.y}
                    ${corners.bottomLeft.x},${corners.bottomLeft.y}
                  `}
                  className="camera-viewport__polygon"
                />

                {/* 3x3 Grid inner lines */}
                {(() => {
                  const p = (t: number, a: Point, b: Point) => ({
                    x: a.x + (b.x - a.x) * t,
                    y: a.y + (b.y - a.y) * t,
                  });
                  const top1 = p(1 / 3, corners.topLeft, corners.topRight);
                  const top2 = p(2 / 3, corners.topLeft, corners.topRight);
                  const bot1 = p(1 / 3, corners.bottomLeft, corners.bottomRight);
                  const bot2 = p(2 / 3, corners.bottomLeft, corners.bottomRight);

                  const left1 = p(1 / 3, corners.topLeft, corners.bottomLeft);
                  const left2 = p(2 / 3, corners.topLeft, corners.bottomLeft);
                  const right1 = p(1 / 3, corners.topRight, corners.bottomRight);
                  const right2 = p(2 / 3, corners.topRight, corners.bottomRight);

                  return (
                    <>
                      <line x1={top1.x} y1={top1.y} x2={bot1.x} y2={bot1.y} stroke="rgba(99, 102, 241, 0.6)" strokeWidth="0.003" />
                      <line x1={top2.x} y1={top2.y} x2={bot2.x} y2={bot2.y} stroke="rgba(99, 102, 241, 0.6)" strokeWidth="0.003" />
                      <line x1={left1.x} y1={left1.y} x2={right1.x} y2={right1.y} stroke="rgba(99, 102, 241, 0.6)" strokeWidth="0.003" />
                      <line x1={left2.x} y1={left2.y} x2={right2.x} y2={right2.y} stroke="rgba(99, 102, 241, 0.6)" strokeWidth="0.003" />
                    </>
                  );
                })()}

                {/* Cell markers */}
                {Array.from({ length: 3 }).map((_, r) =>
                  Array.from({ length: 3 }).map((_, c) => {
                    const center = cellCenter(homography, r, c, BOARD_LAYOUT);
                    const cellSide = board[r]?.[c];
                    const confidence = observation?.cells[r]?.[c]?.confidence ?? 1;
                    const tone = cellSide ? tones[cellSide] : "green";
                    const fillColor = cellSide ? toneColor(tone) : "rgba(255,255,255,0.15)";

                    return (
                      <g key={`cell-${r}-${c}`}>
                        <circle
                          cx={center.x}
                          cy={center.y}
                          r="0.045"
                          fill={fillColor}
                          fillOpacity={cellSide ? 0.85 : 0.3}
                          stroke="#ffffff"
                          strokeWidth="0.004"
                        />
                        {cellSide ? (
                          <text
                            x={center.x}
                            y={center.y + 0.015}
                            textAnchor="middle"
                            fill="#ffffff"
                            fontSize="0.05"
                            fontWeight="bold"
                          >
                            {cellSide === "red" ? "X" : "O"}
                          </text>
                        ) : null}
                      </g>
                    );
                  })
                )}
              </svg>

              {CORNER_HANDLES.map(({ key, label }) => {
                const pt = corners[key];
                return (
                  <button
                    key={key}
                    type="button"
                    className={`camera-corner camera-corner--${key}${dragging === key ? " camera-corner--active" : ""}`}
                    style={{ left: `${pt.x * 100}%`, top: `${pt.y * 100}%` }}
                    onPointerDown={handlePointerDown(key)}
                    aria-label={`Kalibrierungspunkt ${label}`}
                  >
                    <Crosshair aria-hidden="true" size={16} />
                    <span className="camera-corner__label">{label}</span>
                  </button>
                );
              })}
            </div>

            <footer className="camera-viewport__footer">
              <div className="camera-viewport__status">
                <span className="camera-viewport__frames">
                  {frames} {frames === 1 ? "Frame" : "Frames"} ausgewertet
                </span>
                {lastUpdateAt ? (
                  <span className="camera-viewport__time">
                    Letztes Update vor {Math.max(0, Math.round((Date.now() - lastUpdateAt) / 1000))} s
                  </span>
                ) : null}
              </div>

              <div className="camera-viewport__buttons">
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={handleRecalibrate}
                >
                  <RefreshCw aria-hidden="true" size={14} />
                  Neu ausrichten
                </button>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={handleResetBoard}
                >
                  <RotateCcw aria-hidden="true" size={14} />
                  Brett leeren
                </button>
              </div>
            </footer>
          </section>

          <aside className="camera-sidebar">
            <section className="card panel">
              <header className="panel__head">
                <span className="panel__icon" aria-hidden="true">
                  <Trophy size={18} />
                </span>
                <div>
                  <h2 className="panel__title">KI-Analyse &amp; Siegchancen</h2>
                  <p className="panel__subtitle">Echtzeit-Gewinnprognose und bester Zug</p>
                </div>
              </header>

              <WinOdds
                red={odds.red}
                draw={odds.draw}
                yellow={odds.yellow}
                labels={{ red: labels.red, yellow: labels.yellow }}
                tones={tones}
                colors={sideColors}
              />

              <div className="camera-ai-tip" style={{ marginTop: "1rem", padding: "1rem", background: "rgba(99, 102, 241, 0.08)", borderRadius: "0.75rem", border: "1px solid rgba(99, 102, 241, 0.2)" }}>
                <h3 style={{ fontSize: "0.95rem", fontWeight: 600, marginBottom: "0.5rem", color: "#6366f1" }}>
                  Empfohlener Zug für {currentTurn === "red" ? labels.red : labels.yellow}
                </h3>
                {odds.finished ? (
                  <p style={{ fontSize: "0.9rem", color: "#cbd5e1" }}>
                    {winner === "draw" ? "Die Partie endete unentschieden." : `${winner ? labels[winner] : ""} hat gewonnen!`}
                  </p>
                ) : odds.bestIndex !== null ? (
                  <div>
                    <p style={{ fontSize: "0.9rem", color: "#e2e8f0", marginBottom: "0.5rem" }}>
                      Beste Position: Feld <strong>{odds.bestIndex + 1}</strong> (Zeile {Math.floor(odds.bestIndex / 3) + 1}, Spalte {(odds.bestIndex % 3) + 1})
                    </p>
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      onClick={() => setAiMove(odds.bestIndex)}
                    >
                      Zug anzeigen &amp; simulieren
                    </button>
                  </div>
                ) : (
                  <p style={{ fontSize: "0.9rem", color: "#cbd5e1" }}>Kein Zug verfügbar.</p>
                )}
                {aiMove !== null ? (
                  <p style={{ fontSize: "0.85rem", color: "#38bdf8", marginTop: "0.5rem" }}>
                    KI-Empfehlung markiert auf Feld {aiMove + 1}.
                  </p>
                ) : null}
              </div>
            </section>

            <section className="card panel">
              <header className="panel__head">
                <h2 className="panel__title">Erkannte Züge ({moves.length})</h2>
              </header>

              {moves.length === 0 ? (
                <EmptyState title="Noch keine Züge" description="Platziere Kreuze oder Kreise auf dem Brett." />
              ) : (
                <ol className="camera-moves-list">
                  {moves.map((m, idx) => (
                    <li key={idx} className="camera-moves-item">
                      <span className={`badge badge--${m.side}`}>
                        {m.side === "red" ? labels.red : labels.yellow}
                      </span>
                      <span>
                        Feld {(m.location.y * 3) + m.location.x + 1} (Zeile {m.location.y + 1}, Spalte {m.location.x + 1})
                      </span>
                      <span className="camera-moves-time">Zug {m.turn}</span>
                    </li>
                  ))}
                </ol>
              )}

              {moves.length > 0 && winner !== null ? (
                <div style={{ marginTop: "1rem" }}>
                  {saved ? (
                    <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", color: "#22c55e", fontSize: "0.9rem" }}>
                      <CheckCircle2 size={18} />
                      Partie erfolgreich gespeichert!
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="btn btn--primary btn--full"
                      onClick={handleSaveGame}
                      disabled={saving}
                    >
                      <Save aria-hidden="true" size={16} />
                      {saving ? "Speichere..." : "Partie im System speichern"}
                    </button>
                  )}
                  {saveError ? <p style={{ color: "#ef4444", fontSize: "0.85rem", marginTop: "0.5rem" }}>{saveError}</p> : null}
                </div>
              ) : null}
            </section>
          </aside>
        </div>
      </div>
    </AppShell>
  );
};

export default TicTacToeCameraView;
