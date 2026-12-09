/**
 * Kamera-Studio für physische Bretter.
 *
 * Beide Spiele sind gleichzeitig sichtbar: Jede Spielkarte zeigt live das
 * erkannte Brett, die Zahl der Züge und die Konfidenz. Die ausgewählte Karte
 * bekommt das große Kamerabild mit Kalibrierung, Zugliste und Analyse.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, SyntheticEvent } from "react";
import {
  Bot,
  Camera,
  CameraOff,
  CheckCircle2,
  ChevronRight,
  Crosshair,
  Gauge,
  Lightbulb,
  RefreshCw,
  RotateCcw,
  Save,
  Sparkles,
  Trophy,
} from "lucide-react";

import { AppShell } from "./components/AppShell";
import { CameraAnalysis } from "./components/CameraAnalysis";
import { WinOdds } from "./components/WinOdds";
import { Badge, EmptyState, Notice, Spinner } from "./components/ui";
import { useCameraMoveTracker } from "./hooks/useCameraMoveTracker";
import type { CameraTrackerStatus } from "./hooks/useCameraMoveTracker";
import { ApiError, api } from "./lib/api";
import {
  TIC_TAC_TOE_LAYOUT,
  TIC_TAC_TOE_MARK,
  TicTacToeDetector,
  boardStateToTicTacToe,
  cellCenter,
  cellSizeAt,
  cornersFromRect,
  createHomography,
  describeRgb,
  estimateTicTacToeOdds,
  flipCorners,
  rgbToHex,
  rgbToHsv,
  scaleCorners,
  toConnectFourMoves,
  toTicTacToeMoves,
  winnerOf,
} from "./lib/camera";
import type {
  BoardCorners,
  BoardLayout,
  BoardObservation,
  BoardState,
  Point,
  Rgb,
  Side,
  TrackedMove,
} from "./lib/camera";
import { ticTacToeWinner } from "./games/logic/tictactoe";
import { useNavigate } from "./router";
import "./CameraView.css";

export type CameraGameKey = "connect-four" | "tictactoe";

interface GameConfig {
  key: CameraGameKey;
  name: string;
  short: string;
  description: string;
  layout: BoardLayout;
  engine: "connect-four" | "tictactoe";
  accent: string;
}

const GAME_CONFIG: Record<CameraGameKey, GameConfig> = {
  "connect-four": {
    key: "connect-four",
    name: "Vier Gewinnt",
    short: "6 × 7",
    description: "Steine fallen lassen – der Detektor liest die Lochfarben.",
    layout: { rows: 6, cols: 7 },
    engine: "connect-four",
    accent: "#4f6bff",
  },
  tictactoe: {
    key: "tictactoe",
    name: "Tic Tac Toe",
    short: "3 × 3",
    description: "X und O werden an ihrer Form erkannt, nicht an der Farbe.",
    layout: TIC_TAC_TOE_LAYOUT,
    engine: "tictactoe",
    accent: "#9b5cff",
  },
};

const GAME_ORDER: CameraGameKey[] = ["connect-four", "tictactoe"];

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

const TIC_TAC_TOE_DISPLAY: Record<Side, SideDisplay> = {
  red: { label: "X (Rot)", tone: "red", color: "#e0444b" },
  yellow: { label: "O (Gelb)", tone: "yellow", color: "#e8a417" },
};

const FALLBACK_SIDES: Record<Side, SideDisplay> = {
  red: { label: "Rot", tone: "red", color: null },
  yellow: { label: "Gelb", tone: "yellow", color: null },
};

interface GameSnapshot {
  board: BoardState;
  moves: TrackedMove[];
  observation: BoardObservation | null;
  calibrated: boolean;
  winner: Side | "draw" | null;
  frames: number;
  lastUpdateAt: number | null;
  status: CameraTrackerStatus;
}

function emptySnapshot(game: CameraGameKey): GameSnapshot {
  const layout = GAME_CONFIG[game].layout;
  return {
    board: Array.from({ length: layout.rows }, () => Array<Side | null>(layout.cols).fill(null)),
    moves: [],
    observation: null,
    calibrated: false,
    winner: null,
    frames: 0,
    lastUpdateAt: null,
    status: "idle",
  };
}

function initialSnapshots(): Record<CameraGameKey, GameSnapshot> {
  return {
    "connect-four": emptySnapshot("connect-four"),
    tictactoe: emptySnapshot("tictactoe"),
  };
}

/* --------------------------------------------------------------- Darstellung */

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

/** Mittiges Rechteck passend zum Seitenverhältnis des Rasters. */
function defaultCorners(layout: BoardLayout, width: number, height: number): BoardCorners {
  const aspect = layout.cols / layout.rows;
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

function confidenceOf(snapshot: GameSnapshot): number | null {
  return snapshot.observation === null ? null : snapshot.observation.confidence;
}

function statusLabel(status: CameraTrackerStatus, calibrated: boolean): string {
  if (status === "running") return calibrated ? "Tracking aktiv" : "Kalibrierung";
  if (status === "starting") return "Startet …";
  if (status === "error") return "Fehler";
  return "Kamera aus";
}

/* ------------------------------------------------------------------ Einstieg */

interface CameraViewProps {
  /** Startspiel, z. B. über /camera/tictactoe. */
  initialGame?: CameraGameKey;
}

export default function CameraView({ initialGame = "connect-four" }: CameraViewProps) {
  const [game, setGame] = useState<CameraGameKey>(initialGame);
  const [snapshots, setSnapshots] = useState(initialSnapshots);
  const [cameraRunning, setCameraRunning] = useState(false);

  const updateSnapshot = useCallback((key: CameraGameKey, snapshot: GameSnapshot) => {
    setSnapshots((current) => ({ ...current, [key]: snapshot }));
  }, []);

  const selectGame = useCallback((key: CameraGameKey) => {
    setGame((current) => (current === key ? current : key));
  }, []);

  return (
    <AppShell active="camera">
      <section className="hero camera-hero">
        <div>
          <p className="hero__eyebrow">
            <Camera aria-hidden="true" size={15} />
            Kamera-Tracking
          </p>
          <h1 className="hero__title">Brett im Blick – beide Spiele</h1>
          <p className="hero__lead">
            Die Kamera verfolgt wahlweise Vier Gewinnt oder Tic Tac Toe. Beide Spielkarten
            bleiben sichtbar und zeigen live den erkannten Stand, die Konfidenz und die
            KI-Einschätzung.
          </p>
        </div>
      </section>

      <GamePicker game={game} snapshots={snapshots} onSelect={selectGame} />

      <ActiveStudio
        key={game}
        game={game}
        autoStart={cameraRunning}
        onSnapshot={updateSnapshot}
        onRunningChange={setCameraRunning}
      />
    </AppShell>
  );
}

/* ------------------------------------------------------------- Spielauswahl */

interface GamePickerProps {
  game: CameraGameKey;
  snapshots: Record<CameraGameKey, GameSnapshot>;
  onSelect: (game: CameraGameKey) => void;
}

function GamePicker({ game, snapshots, onSelect }: GamePickerProps) {
  return (
    <section className="camera-picker" aria-label="Spiel für die Kamera wählen">
      <header className="camera-picker__head">
        <h2 className="section-title">
          <Sparkles aria-hidden="true" size={18} />
          Spiel auswählen
        </h2>
        <p>Beide Erkennungen laufen in derselben Ansicht – die aktive Karte steuert das Kamerabild.</p>
      </header>

      <div className="camera-picker__grid">
        {GAME_ORDER.map((key) => (
          <GameCard
            key={key}
            config={GAME_CONFIG[key]}
            snapshot={snapshots[key]}
            active={game === key}
            onClick={() => onSelect(key)}
          />
        ))}
      </div>
    </section>
  );
}

interface GameCardProps {
  config: GameConfig;
  snapshot: GameSnapshot;
  active: boolean;
  onClick: () => void;
}

function GameCard({ config, snapshot, active, onClick }: GameCardProps) {
  const confidence = confidenceOf(snapshot);
  const winnerLabel =
    snapshot.winner === null
      ? null
      : snapshot.winner === "draw"
        ? "Unentschieden"
        : `${snapshot.winner === "red" ? "Rot" : "Gelb"} gewinnt`;

  return (
    <button
      type="button"
      className={`camera-game-card${active ? " camera-game-card--active" : ""}`}
      style={{ ["--game-accent" as string]: config.accent }}
      onClick={onClick}
      aria-pressed={active}
    >
      <header className="camera-game-card__head">
        <span className="camera-game-card__badge" aria-hidden="true">
          {config.engine === "tictactoe" ? "#" : "●"}
        </span>
        <div className="camera-game-card__title">
          <strong>{config.name}</strong>
          <span>{config.short}</span>
        </div>
        <span className={`camera-game-card__state camera-game-card__state--${snapshot.status}`}>
          {active
            ? snapshot.status === "running"
              ? "Aktiv"
              : snapshot.status === "starting"
                ? "Startet …"
                : snapshot.status === "error"
                  ? "Fehler"
                  : "Ausgewählt"
            : statusLabel(snapshot.status, snapshot.calibrated)}
        </span>
      </header>

      <p className="camera-game-card__text">{config.description}</p>

      <MiniBoard config={config} board={snapshot.board} observation={snapshot.observation} />

      <footer className="camera-game-card__footer">
        <span>
          <Gauge aria-hidden="true" size={13} />
          {confidence === null ? "–" : `${Math.round(confidence * 100)} %`}
        </span>
        <span>
          <Trophy aria-hidden="true" size={13} />
          {snapshot.moves.length} {snapshot.moves.length === 1 ? "Zug" : "Züge"}
        </span>
        {winnerLabel ? <span className="camera-game-card__result">{winnerLabel}</span> : null}
        <span className="camera-game-card__cta">
          {active ? "Im Kamerabild" : "Auswählen"}
          <ChevronRight aria-hidden="true" size={14} />
        </span>
      </footer>
    </button>
  );
}

interface MiniBoardProps {
  config: GameConfig;
  board: BoardState;
  observation: BoardObservation | null;
}

function MiniBoard({ config, board, observation }: MiniBoardProps) {
  const isTTT = config.engine === "tictactoe";

  return (
    <div
      className={`camera-mini${isTTT ? " camera-mini--ttt" : " camera-mini--c4"}`}
      style={{
        gridTemplateColumns: `repeat(${config.layout.cols}, minmax(0, 1fr))`,
        aspectRatio: `${config.layout.cols} / ${config.layout.rows}`,
      }}
      aria-hidden="true"
    >
      {board.map((line, row) =>
        line.map((cell, col) => {
          const confidence = observation?.cells[row]?.[col]?.confidence ?? null;
          return (
            <span
              key={`${row}-${col}`}
              className={`camera-mini__cell${cell ? ` camera-mini__cell--${cell}` : ""}`}
              title={confidence === null ? undefined : `Erkennung ${Math.round(confidence * 100)} %`}
            >
              {cell === null ? null : isTTT ? TIC_TAC_TOE_MARK[cell] : null}
            </span>
          );
        }),
      )}
    </div>
  );
}

/* --------------------------------------------------------------- Kamerastudio */

interface ActiveStudioProps {
  game: CameraGameKey;
  autoStart: boolean;
  onSnapshot: (game: CameraGameKey, snapshot: GameSnapshot) => void;
  onRunningChange: (running: boolean) => void;
}

function ActiveStudio({ game, autoStart, onSnapshot, onRunningChange }: ActiveStudioProps) {
  const config = GAME_CONFIG[game];
  const isTTT = config.engine === "tictactoe";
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
    reset,
    calibrate,
    snapCalibration,
  } = useCameraMoveTracker({
    calibration: INITIAL_CORNERS,
    layout: config.layout,
    intervalMs: 450,
    tracker: isTTT
      ? { gravity: false, confirmationFrames: 2, resetThreshold: 0.75 }
      : { resetThreshold: 0.5 },
    detection: isTTT ? {} : { model: { assumeEmptyFirstFrame: true } },
    createDetector: isTTT
      ? (corners) => new TicTacToeDetector(corners)
      : undefined,
  });

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sizeRef = useRef<{ width: number; height: number } | null>(null);
  const autoStarted = useRef(false);

  const [videoSize, setVideoSize] = useState<{ width: number; height: number } | null>(null);
  const [corners, setCorners] = useState<BoardCorners | null>(null);
  const [editing, setEditing] = useState(true);
  const [calibrated, setCalibrated] = useState(false);
  const [flipX, setFlipX] = useState(false);
  const [flipY, setFlipY] = useState(false);
  const [dragging, setDragging] = useState<CornerKey | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [snapNotice, setSnapNotice] = useState<string | null>(null);
  const [dismissedFlash, setDismissedFlash] = useState<string | null>(null);

  const winner = useMemo<Side | "draw" | null>(() => {
    if (!isTTT) return winnerOf(board);
    return ticTacToeWinner(boardStateToTicTacToe(board));
  }, [board, isTTT]);

  const counts = useMemo(() => {
    let red = 0;
    let yellow = 0;
    for (const line of board) {
      for (const cell of line) {
        if (cell === "red") red += 1;
        else if (cell === "yellow") yellow += 1;
      }
    }
    return { red, yellow };
  }, [board]);

  const nextSide: Side = useMemo(() => {
    if (moves.length > 0) {
      const first = moves[0].side;
      return moves.length % 2 === 0 ? first : first === "red" ? "yellow" : "red";
    }
    return counts.red <= counts.yellow ? "red" : "yellow";
  }, [moves, counts]);

  const sideDisplay = useMemo<Record<Side, SideDisplay>>(() => {
    if (isTTT) return TIC_TAC_TOE_DISPLAY;
    const learned = observation?.palette?.sides ?? null;
    return {
      red: sideDisplayFor("red", learned?.red ?? null),
      yellow: sideDisplayFor("yellow", learned?.yellow ?? null),
    };
  }, [isTTT, observation]);

  const learnedColors = useMemo(
    () => ({
      red: sideDisplay.red.color ?? undefined,
      yellow: sideDisplay.yellow.color ?? undefined,
    }),
    [sideDisplay],
  );

  const tttBoard = useMemo(
    () => (isTTT ? boardStateToTicTacToe(board) : null),
    [board, isTTT],
  );
  const tttOdds = useMemo(
    () => (tttBoard === null ? null : estimateTicTacToeOdds(tttBoard, nextSide)),
    [tttBoard, nextSide],
  );
  const recommendedIndex = tttOdds?.bestIndex ?? null;

  const latestMove = moves.length === 0 ? null : moves[moves.length - 1];
  const flashKey = latestMove === null ? null : `${latestMove.turn}:${latestMove.capturedAt}`;
  const flashMove = latestMove !== null && flashKey !== dismissedFlash ? latestMove : null;

  useEffect(() => {
    if (flashKey === null) return;
    const timeout = window.setTimeout(() => setDismissedFlash(flashKey), 4000);
    return () => window.clearTimeout(timeout);
  }, [flashKey]);

  useEffect(() => {
    onRunningChange(status === "running");
  }, [status, onRunningChange]);

  useEffect(() => {
    onSnapshot(game, {
      board,
      moves,
      observation,
      calibrated,
      winner,
      frames,
      lastUpdateAt,
      status,
    });
  }, [game, board, moves, observation, calibrated, winner, frames, lastUpdateAt, status, onSnapshot]);

  const baselineBoard = useMemo(() => {
    if (!calibrated) return null;
    const baseline = board.map((line) => [...line]);
    for (const move of moves) {
      if (baseline[move.location.y] !== undefined) {
        baseline[move.location.y][move.location.x] = null;
      }
    }
    return baseline;
  }, [board, calibrated, moves]);

  const baselineEmpty = baselineBoard === null ? null : isEmptyBoard(baselineBoard);

  const canSave =
    calibrated &&
    winner !== null &&
    moves.length > 0 &&
    startedAt !== null &&
    baselineEmpty !== false;

  const handleMetadata = useCallback(
    (event: SyntheticEvent<HTMLVideoElement>) => {
      const video = event.currentTarget;
      const width = video.videoWidth;
      const height = video.videoHeight;
      if (width === 0 || height === 0) return;

      const previous = sizeRef.current;
      sizeRef.current = { width, height };
      setVideoSize({ width, height });
      setCorners((current) => {
        if (current !== null && previous !== null) {
          return scaleCorners(current, width / previous.width, height / previous.height);
        }
        return current ?? defaultCorners(config.layout, width, height);
      });
    },
    [config.layout],
  );

  const handleStart = useCallback(async () => {
    setSavedId(null);
    setSaveError(null);
    setSnapNotice(null);
    await start();
  }, [start]);

  useEffect(() => {
    if (!autoStart || autoStarted.current || status !== "idle") return;
    autoStarted.current = true;
    void handleStart();
  }, [autoStart, handleStart, status]);

  const handleStop = useCallback(() => {
    stop();
    reset();
    setEditing(true);
    setCalibrated(false);
    setStartedAt(null);
    setSavedId(null);
    setSaveError(null);
    setSnapNotice(null);
  }, [reset, stop]);

  const applyCalibration = useCallback(() => {
    if (corners === null) return;

    let aligned = corners;
    if (!isTTT) {
      const snapped = snapCalibration(corners);
      if (snapped !== null) {
        aligned = snapped;
        setCorners(snapped);
        setSnapNotice("Raster automatisch am Lochmuster ausgerichtet.");
      } else {
        setSnapNotice("Raster konnte nicht automatisch ausgerichtet werden. Prüfe die Ecken von Hand.");
      }
    } else {
      setSnapNotice("Raster übernommen. Zeichne X und O deutlich in die Felder.");
    }

    calibrate(flipCorners(aligned, flipX, flipY), { resetColors: true });
    reset();
    setCalibrated(true);
    setEditing(false);
    setStartedAt(Date.now());
    setSavedId(null);
    setSaveError(null);
  }, [calibrate, corners, flipX, flipY, isTTT, reset, snapCalibration]);

  const handleSnapCalibration = useCallback(() => {
    if (corners === null || isTTT) return;
    const snapped = snapCalibration(corners);
    if (snapped === null) {
      setSnapNotice("Raster konnte nicht automatisch ausgerichtet werden.");
      return;
    }
    setCorners(snapped);
    calibrate(flipCorners(snapped, flipX, flipY));
    setSnapNotice("Raster am Lochmuster ausgerichtet.");
  }, [calibrate, corners, flipX, flipY, isTTT, snapCalibration]);

  const beginEditing = useCallback(() => {
    reset();
    setEditing(true);
    setCalibrated(false);
    setStartedAt(null);
    setSavedId(null);
    setSaveError(null);
    setSnapNotice(null);
  }, [reset]);

  const handleResetCorners = useCallback(() => {
    if (videoSize === null) return;
    setCorners(defaultCorners(config.layout, videoSize.width, videoSize.height));
  }, [config.layout, videoSize]);

  const restartTracking = useCallback(() => {
    reset();
    setStartedAt(Date.now());
    setSavedId(null);
    setSaveError(null);
  }, [reset]);

  const handleSave = useCallback(async () => {
    if (!canSave || winner === null || startedAt === null) return;

    setSaving(true);
    setSaveError(null);
    try {
      if (isTTT) {
        await api.recordGame(
          "tictactoe",
          { moves: toTicTacToeMoves(moves), winner },
          { sessionId: null, players: { red: null, yellow: null }, startedAt, pausedMs: 0 },
        );
        setSavedId("tictactoe");
      } else {
        const saved = await api.recordConnectFourGame(
          { moves: toConnectFourMoves(moves), winner },
          { sessionId: null, players: { red: null, yellow: null }, startedAt, pausedMs: 0 },
        );
        setSavedId(saved.id);
      }
    } catch (cause) {
      setSaveError(
        cause instanceof ApiError ? cause.message : "Die Partie konnte nicht gespeichert werden.",
      );
    } finally {
      setSaving(false);
    }
  }, [canSave, isTTT, moves, startedAt, winner]);

  const handleCornerDown =
    (key: CornerKey) => (event: ReactPointerEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(key);
    };

  const handleCornerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (dragging === null || videoSize === null || stageRef.current === null) return;

    const rect = stageRef.current.getBoundingClientRect();
    const x = clamp(((event.clientX - rect.left) / rect.width) * videoSize.width, 0, videoSize.width);
    const y = clamp(((event.clientY - rect.top) / rect.height) * videoSize.height, 0, videoSize.height);

    setCorners((current) => (current === null ? current : { ...current, [dragging]: { x, y } }));
  };

  const handleCornerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDragging(null);
  };

  /* --------------------------------------------------------- Overlay zeichnen */

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null || videoSize === null || corners === null) return;

    const context = canvas.getContext("2d");
    if (context === null) return;

    const { width, height } = videoSize;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    context.clearRect(0, 0, width, height);

    let transform;
    try {
      transform = createHomography(corners);
    } catch {
      return;
    }

    const { topLeft, topRight, bottomRight, bottomLeft } = corners;
    const lineWidth = Math.max(1, Math.min(width, height) * 0.0022);
    const outlineWidth = Math.max(2, Math.min(width, height) * 0.0045);
    const { rows, cols } = config.layout;

    context.save();
    context.beginPath();
    context.rect(0, 0, width, height);
    context.moveTo(topLeft.x, topLeft.y);
    context.lineTo(topRight.x, topRight.y);
    context.lineTo(bottomRight.x, bottomRight.y);
    context.lineTo(bottomLeft.x, bottomLeft.y);
    context.closePath();
    context.fillStyle = "rgba(4, 8, 18, 0.38)";
    context.fill("evenodd");
    context.restore();

    context.beginPath();
    for (let col = 0; col <= cols; col += 1) {
      const from = transform.pointAt(col / cols, 0);
      const to = transform.pointAt(col / cols, 1);
      context.moveTo(from.x, from.y);
      context.lineTo(to.x, to.y);
    }
    for (let row = 0; row <= rows; row += 1) {
      const from = transform.pointAt(0, row / rows);
      const to = transform.pointAt(1, row / rows);
      context.moveTo(from.x, from.y);
      context.lineTo(to.x, to.y);
    }
    context.strokeStyle = editing ? "rgba(255, 255, 255, 0.42)" : "rgba(255, 255, 255, 0.58)";
    context.lineWidth = lineWidth;
    context.stroke();

    context.beginPath();
    context.moveTo(topLeft.x, topLeft.y);
    context.lineTo(topRight.x, topRight.y);
    context.lineTo(bottomRight.x, bottomRight.y);
    context.lineTo(bottomLeft.x, bottomLeft.y);
    context.closePath();
    context.strokeStyle = editing ? "#a5abff" : "#35c48c";
    context.lineWidth = outlineWidth;
    context.stroke();

    if (!calibrated) return;

    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        const side = board[row]?.[col] ?? null;
        const center = cellCenter(config.layout, row, col);
        // Der Detektor liest mit gespiegelten Ecken; die Markierungen müssen
        // deshalb an derselben gespiegelten Stelle im Kamerabild liegen.
        const point = transform.pointAt(
          flipX ? 1 - center.x : center.x,
          flipY ? 1 - center.y : center.y,
        );
        const size = cellSizeAt(transform, config.layout, row, col);
        const cell = Math.min(size.width, size.height);

        if (!isTTT) {
          if (side === null) continue;
          const radius = Math.max(2, cell * 0.36);
          context.save();
          context.globalAlpha = 0.82;
          context.beginPath();
          context.arc(point.x, point.y, radius, 0, Math.PI * 2);
          context.fillStyle = sideDisplay[side].color ?? toneColor(sideDisplay[side].tone);
          context.fill();
          context.restore();
          context.lineWidth = Math.max(1, radius * 0.14);
          context.strokeStyle = "rgba(255, 255, 255, 0.72)";
          context.stroke();
          continue;
        }

        const index = row * cols + col;
        if (index === recommendedIndex && !editing) {
          context.beginPath();
          context.arc(point.x, point.y, cell * 0.42, 0, Math.PI * 2);
          context.fillStyle = "rgba(155, 92, 255, 0.22)";
          context.fill();
          context.setLineDash([cell * 0.08, cell * 0.06]);
          context.lineWidth = Math.max(1.5, cell * 0.03);
          context.strokeStyle = "#c4a3ff";
          context.stroke();
          context.setLineDash([]);
        }

        if (side === null) continue;

        const color = sideDisplay[side].color ?? toneColor(sideDisplay[side].tone);
        context.strokeStyle = color;
        context.lineWidth = Math.max(2, cell * 0.09);
        context.lineCap = "round";

        if (TIC_TAC_TOE_MARK[side] === "X") {
          const arm = cell * 0.24;
          context.beginPath();
          context.moveTo(point.x - arm, point.y - arm);
          context.lineTo(point.x + arm, point.y + arm);
          context.moveTo(point.x + arm, point.y - arm);
          context.lineTo(point.x - arm, point.y + arm);
          context.stroke();
        } else {
          context.beginPath();
          context.arc(point.x, point.y, cell * 0.26, 0, Math.PI * 2);
          context.stroke();
        }
      }
    }
  }, [board, calibrated, config.layout, corners, editing, flipX, flipY, isTTT, recommendedIndex, sideDisplay, videoSize]);

  const winnerLabel =
    winner === null
      ? null
      : winner === "draw"
        ? "Unentschieden"
        : `${sideDisplay[winner].label} gewinnt`;

  const stageStyle =
    videoSize === null ? undefined : { aspectRatio: `${videoSize.width} / ${videoSize.height}` };

  return (
    <>
      {typeof window !== "undefined" && !window.isSecureContext ? (
        <Notice tone="warn" title="Kamera braucht HTTPS oder localhost">
          Der Browser gibt die Kamera nur in einem sicheren Kontext frei. Öffne die Seite über{" "}
          <code>https://…</code> oder lokal über <code>http://localhost:5173</code>.
        </Notice>
      ) : null}

      {error ? (
        <Notice tone="danger" title="Kamera konnte nicht gestartet werden">
          {error}
        </Notice>
      ) : null}

      <div className="camera-layout">
        <section className="card panel camera-panel" aria-labelledby="camera-preview-title">
          <header className="panel__head camera-panel__head">
            <span className="panel__icon" aria-hidden="true">
              <Crosshair size={18} />
            </span>
            <div>
              <h2 className="panel__title" id="camera-preview-title">
                Kamerabild · {config.name}
              </h2>
              <p className="panel__subtitle">
                {editing
                  ? `Ecken auf das ${config.layout.rows}×${config.layout.cols}-Raster ziehen`
                  : isTTT
                    ? "X und O werden an der Form erkannt"
                    : "Raster und erkannte Steine werden eingeblendet"}
              </p>
            </div>

            <div className="camera-head__actions">
              {status === "running" ? (
                <button type="button" className="btn btn--ghost btn--sm" onClick={handleStop}>
                  <CameraOff aria-hidden="true" size={16} />
                  Stoppen
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={() => void handleStart()}
                  disabled={status === "starting"}
                >
                  {status === "starting" ? (
                    <Spinner label="Kamera startet" />
                  ) : (
                    <>
                      <Camera aria-hidden="true" size={16} />
                      Kamera starten
                    </>
                  )}
                </button>
              )}
            </div>
          </header>

          <div className="camera-stage" ref={stageRef} style={stageStyle} data-editing={editing || undefined}>
            <video
              ref={videoRef}
              className="camera-stage__video"
              muted
              playsInline
              autoPlay
              onLoadedMetadata={handleMetadata}
            />

            {status === "running" && videoSize !== null ? (
              <canvas ref={canvasRef} className="camera-stage__overlay" aria-hidden="true" />
            ) : null}

            {flashMove !== null && calibrated ? (
              <div className="camera-flash" role="status" aria-live="polite">
                <span
                  className={`camera-dot camera-dot--${sideDisplay[flashMove.side].tone}`}
                  style={
                    sideDisplay[flashMove.side].color
                      ? { background: sideDisplay[flashMove.side].color ?? undefined }
                      : undefined
                  }
                  aria-hidden="true"
                />
                <span>
                  <strong>
                    {sideDisplay[flashMove.side].label}:{" "}
                    {isTTT
                      ? `Feld ${flashMove.location.y * 3 + flashMove.location.x + 1}`
                      : `Spalte ${flashMove.location.x + 1}`}
                  </strong>
                  <span>
                    Zug {flashMove.turn} erkannt · {Math.round(flashMove.confidence * 100)} % Konfidenz
                  </span>
                </span>
              </div>
            ) : null}

            {status !== "running" || videoSize === null ? (
              <div className="camera-stage__placeholder">
                <CameraOff aria-hidden="true" size={34} />
                <p>
                  {status === "starting"
                    ? "Kamera startet …"
                    : status === "error"
                      ? "Kamera nicht verfügbar"
                      : "Kamera ist aus"}
                </p>
                <span>
                  {status === "error"
                    ? "Prüfe die Browser-Berechtigung und versuche es erneut."
                    : "Starte die Kamera, um das Brett zu kalibrieren."}
                </span>
              </div>
            ) : null}

            {status === "running" && editing && videoSize !== null && corners !== null
              ? CORNER_HANDLES.map(({ key, label }) => {
                  const point: Point = corners[key];
                  return (
                    <button
                      key={key}
                      type="button"
                      className="camera-corner"
                      style={{
                        left: `${(point.x / videoSize.width) * 100}%`,
                        top: `${(point.y / videoSize.height) * 100}%`,
                      }}
                      aria-label={`${label}: Ecke des Bretts verschieben`}
                      title={label}
                      onPointerDown={handleCornerDown(key)}
                      onPointerMove={handleCornerMove}
                      onPointerUp={handleCornerUp}
                      onPointerCancel={handleCornerUp}
                    />
                  );
                })
              : null}
          </div>

          <div className="camera-toolbar">
            <span className={`camera-status camera-status--${calibrated ? "live" : status}`}>
              {statusLabel(status, calibrated)}
            </span>

            <div className="camera-palette" aria-live="polite">
              <span>Erkannte Seiten</span>
              {(["red", "yellow"] as const).map((side) => (
                <span className="camera-palette__item" key={side}>
                  <i
                    className="camera-dot"
                    style={
                      sideDisplay[side].color
                        ? { background: sideDisplay[side].color ?? undefined }
                        : undefined
                    }
                    aria-hidden="true"
                  />
                  {sideDisplay[side].color === null && !isTTT
                    ? "wird gelernt …"
                    : sideDisplay[side].label}
                </span>
              ))}
            </div>

            {status === "running" ? (
              <>
                {editing ? (
                  <button
                    type="button"
                    className="btn btn--primary btn--sm"
                    onClick={applyCalibration}
                    disabled={corners === null}
                  >
                    <CheckCircle2 aria-hidden="true" size={15} />
                    Kalibrierung übernehmen
                  </button>
                ) : (
                  <button type="button" className="btn btn--ghost btn--sm" onClick={beginEditing}>
                    <Crosshair aria-hidden="true" size={15} />
                    Ecken anpassen
                  </button>
                )}

                {!isTTT ? (
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={handleSnapCalibration}
                    disabled={corners === null}
                  >
                    <Crosshair aria-hidden="true" size={15} />
                    Raster einrasten
                  </button>
                ) : null}

                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={handleResetCorners}
                  disabled={videoSize === null}
                >
                  <RotateCcw aria-hidden="true" size={15} />
                  Ecken zurücksetzen
                </button>
              </>
            ) : null}
          </div>

          {snapNotice !== null ? <p className="camera-hint">{snapNotice}</p> : null}

          {editing && status === "running" ? (
            <>
              <div className="camera-orientation">
                <label>
                  <input type="checkbox" checked={flipX} onChange={(event) => setFlipX(event.target.checked)} />
                  Spalten spiegeln (X)
                </label>
                <label>
                  <input type="checkbox" checked={flipY} onChange={(event) => setFlipY(event.target.checked)} />
                  Reihen spiegeln (Y)
                </label>
                <span>Nur nötig, wenn die Kamera auf der Gegenseite steht.</span>
              </div>
              <p className="camera-hint">
                {isTTT
                  ? "Ziehe die vier Punkte auf die äußeren Ecken des 3×3-Rasters. Richte die Kamera ruhig und gerade aus, zeichne X und O deutlich in die Felder und achte auf gutes Licht. Die erste Kalibrierung sollte auf einem leeren Raster passieren."
                  : "Ziehe die vier Punkte auf die äußeren Ecken des Rasters, nicht auf den Rahmen des Bretts. Beim Übernehmen richtet die App das Raster zusätzlich automatisch am Lochmuster aus – ein paar Pixel Ungenauigkeit sind also kein Problem. Die erste Kalibrierung sollte auf einem leeren Brett passieren."}
              </p>
            </>
          ) : null}
        </section>

        <section className="card panel camera-side" aria-labelledby="camera-tracking-title">
          <header className="panel__head">
            <span className="panel__icon" aria-hidden="true">
              <Trophy size={18} />
            </span>
            <div>
              <h2 className="panel__title" id="camera-tracking-title">
                Erkannte Partie · {config.name}
              </h2>
              <p className="panel__subtitle">
                {calibrated ? `${moves.length} erkannte Züge` : "Noch nicht kalibriert"}
              </p>
            </div>
          </header>

          {!calibrated ? (
            <EmptyState icon={Crosshair} title="Kalibrierung fehlt">
              Starte die Kamera, ziehe die vier Ecken auf das Brett und übernimm die Kalibrierung.
              Danach zählt die App jeden neuen Zug.
            </EmptyState>
          ) : (
            <>
              <div className="camera-summary">
                <Badge tone={winner === null ? "live" : "done"}>{winnerLabel ?? "Tracking läuft"}</Badge>
                <span>{moves.length} Züge</span>
                {observation !== null ? (
                  <span>Erkennung {Math.round(observation.confidence * 100)} %</span>
                ) : null}
              </div>

              {isTTT ? (
                <TicTacToeBoardView board={board} recommended={recommendedIndex} turn={nextSide} />
              ) : (
                <div className="camera-board" role="grid" aria-label="Erkanntes Vier-Gewinnt-Brett">
                  {board.map((line, row) =>
                    line.map((cell, col) => {
                      const confidence = observation?.cells[row]?.[col]?.confidence ?? null;
                      const display = cell === null ? null : sideDisplay[cell];
                      return (
                        <span
                          key={`${row}-${col}`}
                          className={`camera-board__cell ${display === null ? "" : display.tone}`}
                          style={display?.color ? { background: chipBackground(display.color) } : undefined}
                          title={confidence === null ? undefined : `Erkennung: ${Math.round(confidence * 100)} %`}
                          aria-hidden="true"
                        >
                          {confidence !== null && confidence < 0.5 ? (
                            <i className="camera-board__uncertain" />
                          ) : null}
                        </span>
                      );
                    }),
                  )}
                </div>
              )}

              <p className="camera-turn">
                {winner === null ? (
                  <>
                    <span
                      className={`camera-dot camera-dot--${sideDisplay[nextSide].tone}`}
                      style={
                        sideDisplay[nextSide].color
                          ? { background: sideDisplay[nextSide].color ?? undefined }
                          : undefined
                      }
                      aria-hidden="true"
                    />
                    {sideDisplay[nextSide].label} ist am Zug.
                  </>
                ) : winner === "draw" ? (
                  "Das Brett ist voll – Unentschieden."
                ) : (
                  `${sideDisplay[winner].label} hat gewonnen.`
                )}
              </p>

              {isTTT && tttOdds !== null ? (
                <TicTacToeAnalysis odds={tttOdds} turn={nextSide} labels={sideDisplay} winner={winner} />
              ) : (
                <>
                  <WinOdds
                    board={board}
                    currentPlayer={nextSide}
                    winner={winner}
                    labels={{ red: sideDisplay.red.label, yellow: sideDisplay.yellow.label }}
                    tones={{ red: sideDisplay.red.tone, yellow: sideDisplay.yellow.tone }}
                    colors={learnedColors}
                  />
                  <CameraAnalysis
                    board={board}
                    startBoard={baselineBoard}
                    moves={moves}
                    observation={observation}
                    frames={frames}
                    lastUpdateAt={lastUpdateAt}
                    currentPlayer={nextSide}
                    winner={winner}
                    labels={{ red: sideDisplay.red.label, yellow: sideDisplay.yellow.label }}
                    tones={{ red: sideDisplay.red.tone, yellow: sideDisplay.yellow.tone }}
                    colors={learnedColors}
                  />
                </>
              )}

              {baselineEmpty === false ? (
                <Notice tone="warn" title="Tracking ab laufendem Brett">
                  Beim Start lagen bereits Steine auf dem Brett. Die erkannten Züge lassen sich
                  deshalb nicht als vollständiger Verlauf speichern. Räume das Brett leer und
                  starte eine neue Partie.
                </Notice>
              ) : null}

              {saveError ? (
                <Notice tone="danger" title="Partie konnte nicht gespeichert werden">
                  {saveError}
                </Notice>
              ) : null}

              {savedId ? (
                <Notice
                  tone="success"
                  title="Partie gespeichert"
                  action={
                    <button type="button" className="btn btn--ghost btn--sm" onClick={() => navigate("/play")}>
                      Zu den Verläufen
                    </button>
                  }
                >
                  Der Verlauf liegt in der Datenbank.
                </Notice>
              ) : null}

              <div className="panel__actions">
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={() => void handleSave()}
                  disabled={!canSave || saving}
                >
                  {saving ? (
                    <Spinner label="Speichert" />
                  ) : (
                    <>
                      <Save aria-hidden="true" size={15} />
                      Partie speichern
                    </>
                  )}
                </button>
                <button type="button" className="btn btn--ghost btn--sm" onClick={restartTracking}>
                  <RefreshCw aria-hidden="true" size={15} />
                  Neue Partie
                </button>
              </div>

              <h3 className="camera-moves__title">Züge</h3>
              {moves.length === 0 ? (
                <p className="camera-hint">
                  Noch keine Züge erkannt. {isTTT ? "Zeichne ein X oder O in ein Feld." : "Lass einen Stein fallen – die App bestätigt ihn über zwei Frames."}
                </p>
              ) : (
                <ol className="camera-moves">
                  {moves
                    .slice()
                    .reverse()
                    .map((move) => (
                      <li key={move.turn} className="camera-move">
                        <span className="camera-move__side">
                          <span
                            className={`camera-dot camera-dot--${sideDisplay[move.side].tone}`}
                            style={
                              sideDisplay[move.side].color
                                ? { background: sideDisplay[move.side].color ?? undefined }
                                : undefined
                            }
                            aria-hidden="true"
                          />
                          {isTTT ? TIC_TAC_TOE_MARK[move.side] : sideDisplay[move.side].label}
                        </span>
                        <span>Zug {move.turn}</span>
                        <span>
                          {isTTT
                            ? `Feld ${move.location.y * 3 + move.location.x + 1}`
                            : `Spalte ${move.location.x + 1}`}
                        </span>
                        <span>{Math.round(move.confidence * 100)} %</span>
                      </li>
                    ))}
                </ol>
              )}
            </>
          )}
        </section>
      </div>
    </>
  );
}

/* -------------------------------------------------------------- Teilansichten */

interface TicTacToeBoardViewProps {
  board: BoardState;
  recommended: number | null;
  turn: Side;
}

function TicTacToeBoardView({ board, recommended, turn }: TicTacToeBoardViewProps) {
  return (
    <div className="ttt-camera-board" role="grid" aria-label="Erkanntes Tic-Tac-Toe-Brett">
      {board.map((line, row) =>
        line.map((cell, col) => {
          const index = row * 3 + col;
          const hinted = recommended === index && cell === null;
          return (
            <span
              key={`${row}-${col}`}
              className={`ttt-camera-board__cell${cell ? ` ttt-camera-board__cell--${cell}` : ""}${
                hinted ? " ttt-camera-board__cell--hint" : ""
              }`}
              aria-hidden="true"
            >
              {cell ? TIC_TAC_TOE_MARK[cell] : ""}
              {hinted ? (
                <em className="ttt-camera-board__hint" title="KI-Empfehlung für den nächsten Zug">
                  {TIC_TAC_TOE_MARK[turn]}
                </em>
              ) : null}
            </span>
          );
        }),
      )}
    </div>
  );
}

interface TicTacToeAnalysisProps {
  odds: ReturnType<typeof estimateTicTacToeOdds>;
  turn: Side;
  labels: Record<Side, SideDisplay>;
  winner: Side | "draw" | null;
}

function TicTacToeAnalysis({ odds, turn, labels, winner }: TicTacToeAnalysisProps) {
  const running = winner === null;
  const verdict = odds.finished
    ? winner === "draw" || winner === null
      ? "Die Partie ist unentschieden."
      : `${labels[winner].label} hat gewonnen.`
    : odds.outcome > 0
      ? `${labels[turn].label} kann mit perfektem Spiel gewinnen.`
      : odds.outcome === 0
        ? "Mit perfektem Spiel endet die Partie unentschieden."
        : `${labels[turn].label} verliert bei perfektem Gegenspiel – nur ein Fehler hilft noch.`;

  const advice =
    odds.bestIndex === null
      ? null
      : `Tipp für ${labels[turn].label}: Feld ${odds.bestIndex + 1} (Zeile ${Math.floor(odds.bestIndex / 3) + 1}, Spalte ${(odds.bestIndex % 3) + 1})`;

  const barLabel = `Gewinnchancen: ${labels.red.label} ${odds.red} Prozent, Unentschieden ${odds.draw} Prozent, ${labels.yellow.label} ${odds.yellow} Prozent.`;

  return (
    <section className="c4-odds" aria-label="KI-Analyse Tic Tac Toe">
      <header className="c4-odds__head">
        <span className="c4-odds__title">
          <Bot aria-hidden="true" size={15} />
          KI-Analyse
        </span>
        <span className={`c4-odds__state${running ? " c4-odds__state--live" : ""}`}>
          {running ? <span className="pulse" aria-hidden="true" /> : null}
          {running ? "live" : "Endstand"}
        </span>
      </header>

      <div className="c4-odds__bar" role="img" aria-label={barLabel}>
        {odds.red > 0 ? (
          <span className="c4-odds__part c4-odds__part--red" style={{ width: `${odds.red}%` }} aria-hidden="true">
            {odds.red >= 12 ? `${odds.red}%` : null}
          </span>
        ) : null}
        {odds.draw > 0 ? (
          <span className="c4-odds__part c4-odds__part--draw" style={{ width: `${odds.draw}%` }} aria-hidden="true">
            {odds.draw >= 12 ? `${odds.draw}%` : null}
          </span>
        ) : null}
        {odds.yellow > 0 ? (
          <span className="c4-odds__part c4-odds__part--yellow" style={{ width: `${odds.yellow}%` }} aria-hidden="true">
            {odds.yellow >= 12 ? `${odds.yellow}%` : null}
          </span>
        ) : null}
      </div>

      <ul className="c4-odds__legend">
        <li>
          <i className="c4-odds__dot c4-odds__dot--red" aria-hidden="true" />
          {labels.red.label} <strong>{odds.red} %</strong>
        </li>
        <li>
          <i className="c4-odds__dot c4-odds__dot--draw" aria-hidden="true" />
          Unentschieden <strong>{odds.draw} %</strong>
        </li>
        <li>
          <i className="c4-odds__dot c4-odds__dot--yellow" aria-hidden="true" />
          {labels.yellow.label} <strong>{odds.yellow} %</strong>
        </li>
      </ul>

      <p className="c4-odds__headline">{verdict}</p>

      {advice && running ? (
        <p className="c4-odds__advice">
          <Lightbulb aria-hidden="true" size={14} />
          <span>{advice}</span>
        </p>
      ) : null}

      <p className="c4-odds__hint">
        Minimax mit perfektem Gegenspiel – ein theoretischer Wert, keine Garantie.
      </p>

      <p className="sr-only" aria-live="polite">
        {barLabel} {verdict}
      </p>
    </section>
  );
}
