/**
 * Tic-Tac-Toe-Erkennung und KI-Analyse.
 *
 * Anders als bei Vier Gewinnt unterscheiden sich X und O nicht zuverlässig
 * über die Farbe – meist wird mit demselben Stift gezeichnet. Der Detektor
 * liest deshalb die Form jeder Zelle: Ein X kreuzt die Mitte, ein O bildet
 * einen Ring mit leerer Mitte.
 */

import type { Side } from "../../types.ts";
import {
  ticTacToeMove,
  ticTacToeWinner,
  type TicTacToeBoard,
  type TicTacToeCell,
} from "../../games/logic/tictactoe.ts";
import { cellCenter, cellSizeAt, createHomography, type Homography } from "./geometry.ts";
import type {
  BoardCorners,
  BoardDetector,
  BoardLayout,
  BoardObservation,
  BoardState,
  CellObservation,
  PixelSource,
  Rgb,
  TrackedMove,
} from "./types.ts";

export const TIC_TAC_TOE_LAYOUT: BoardLayout = { rows: 3, cols: 3 };

/** Seite "red" wird als X dargestellt, "yellow" als O. */
export const TIC_TAC_TOE_MARK: Record<Side, "X" | "O"> = { red: "X", yellow: "O" };

export function emptyTicTacToeGrid(): BoardState {
  return Array.from({ length: TIC_TAC_TOE_LAYOUT.rows }, () =>
    Array<Side | null>(TIC_TAC_TOE_LAYOUT.cols).fill(null),
  );
}

export function boardStateToTicTacToe(board: BoardState): TicTacToeBoard {
  const result: TicTacToeCell[] = [];
  for (let row = 0; row < TIC_TAC_TOE_LAYOUT.rows; row += 1) {
    for (let col = 0; col < TIC_TAC_TOE_LAYOUT.cols; col += 1) {
      result.push(board[row]?.[col] ?? null);
    }
  }
  return result;
}

export function ticTacToeToBoardState(board: TicTacToeBoard): BoardState {
  const result = emptyTicTacToeGrid();
  board.forEach((cell, index) => {
    const row = Math.floor(index / TIC_TAC_TOE_LAYOUT.cols);
    const col = index % TIC_TAC_TOE_LAYOUT.cols;
    result[row][col] = cell;
  });
  return result;
}

/** Brettzustand aus erkannten Zügen auf einem Startbrett nachbauen. */
export function ticTacToeBoardAfter(
  start: TicTacToeBoard,
  moves: readonly TrackedMove[],
): TicTacToeBoard {
  const board = start.slice();
  for (const move of moves) {
    const index = move.location.y * TIC_TAC_TOE_LAYOUT.cols + move.location.x;
    if (index >= 0 && index < board.length && board[index] === null) {
      board[index] = move.side;
    }
  }
  return board;
}

/* --------------------------------------------------------------- Detektor */

const GRID = 15;
const RANGE = 0.42;
const MIN_INK = 0.05;
const MIN_CONTRAST = 24;
const INK_DISTANCE = 42;

function luminance(color: Rgb): number {
  return 0.299 * color.r + 0.587 * color.g + 0.114 * color.b;
}

function distance(a: Rgb, b: Rgb): number {
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

interface CellReading {
  side: Side | null;
  confidence: number;
  color: Rgb;
}

/**
 * Klassifiziert eine Zelle als X, O oder leer.
 *
 * Alle Proben liegen in einem 15×15-Raster innerhalb der Zelle. Die mittlere
 * Farbe des Rasters dient als Hintergrund; deutlich abweichende Punkte gelten
 * als Tinte. Aus der Verteilung der Tinte werden Ring-, Achsen-, Diagonal- und
 * Mittelpunktanteil berechnet.
 */
function classifyShape(
  source: PixelSource,
  transform: Homography,
  row: number,
  col: number,
  sampleRadius: number,
): CellReading {
  const center = cellCenter(TIC_TAC_TOE_LAYOUT, row, col);
  const cellW = 1 / TIC_TAC_TOE_LAYOUT.cols;
  const cellH = 1 / TIC_TAC_TOE_LAYOUT.rows;

  const samples: Array<{ color: Rgb; x: number; y: number }> = [];
  for (let iy = 0; iy < GRID; iy += 1) {
    for (let ix = 0; ix < GRID; ix += 1) {
      const x = -RANGE + (2 * RANGE * ix) / (GRID - 1);
      const y = -RANGE + (2 * RANGE * iy) / (GRID - 1);
      const point = transform.pointAt(center.x + x * cellW, center.y + y * cellH);
      samples.push({ color: source.averageColor(point.x, point.y, sampleRadius), x, y });
    }
  }

  const background: Rgb = {
    r: median(samples.map((sample) => sample.color.r)),
    g: median(samples.map((sample) => sample.color.g)),
    b: median(samples.map((sample) => sample.color.b)),
  };

  const luminances = samples.map((sample) => luminance(sample.color));
  const contrast = Math.max(...luminances) - Math.min(...luminances);

  const ink: boolean[] = samples.map(
    (sample) => distance(sample.color, background) > INK_DISTANCE,
  );
  const coverage = ink.filter(Boolean).length / ink.length;

  if (contrast < MIN_CONTRAST || coverage < MIN_INK) {
    return {
      side: null,
      confidence: Math.max(0, 1 - coverage / MIN_INK),
      color: background,
    };
  }

  let ringSum = 0;
  let ringCount = 0;
  let centerSum = 0;
  let centerCount = 0;
  let axisSum = 0;
  let axisCount = 0;
  let diagonalSum = 0;
  let diagonalCount = 0;
  let inkColor: Rgb = { r: 0, g: 0, b: 0 };
  let inkPixels = 0;

  samples.forEach((sample, index) => {
    const radius = Math.hypot(sample.x, sample.y);
    const marked = ink[index];

    if (radius >= 0.24 && radius <= 0.4) {
      ringSum += marked ? 1 : 0;
      ringCount += 1;
    }
    if (Math.abs(sample.x) <= 0.12 && Math.abs(sample.y) <= 0.12) {
      centerSum += marked ? 1 : 0;
      centerCount += 1;
    }
    if (radius >= 0.24 && radius <= 0.4 && (Math.abs(sample.x) <= 0.07 || Math.abs(sample.y) <= 0.07)) {
      axisSum += marked ? 1 : 0;
      axisCount += 1;
    }
    if (radius >= 0.16 && radius <= 0.4 && Math.abs(Math.abs(sample.x) - Math.abs(sample.y)) <= 0.07) {
      diagonalSum += marked ? 1 : 0;
      diagonalCount += 1;
    }
    if (marked) {
      inkColor = {
        r: inkColor.r + sample.color.r,
        g: inkColor.g + sample.color.g,
        b: inkColor.b + sample.color.b,
      };
      inkPixels += 1;
    }
  });

  const ring = ringCount === 0 ? 0 : ringSum / ringCount;
  const middle = centerCount === 0 ? 0 : centerSum / centerCount;
  const axis = axisCount === 0 ? 0 : axisSum / axisCount;
  const diagonal = diagonalCount === 0 ? 0 : diagonalSum / diagonalCount;

  // X: viel Tinte auf den Diagonalen und in der Mitte, wenig auf den Achsen.
  const xScore = diagonal * 1.15 + middle * 1.05 - axis * 1.1;
  // O: geschlossener Ring, leere Mitte.
  const oScore = ring * 1.2 - middle * 1.1 + axis * 0.25;

  const side: Side = xScore >= oScore ? "red" : "yellow";
  const margin = Math.abs(xScore - oScore);
  const confidence = Math.min(1, Math.max(0.5, 0.55 + margin * 0.45));

  const color: Rgb =
    inkPixels === 0
      ? background
      : {
          r: inkColor.r / inkPixels,
          g: inkColor.g / inkPixels,
          b: inkColor.b / inkPixels,
        };

  return { side, confidence, color };
}

export class TicTacToeDetector implements BoardDetector {
  readonly layout: BoardLayout = TIC_TAC_TOE_LAYOUT;
  private corners: BoardCorners;
  private readonly sampleRadius: number;

  constructor(corners: BoardCorners, sampleRadius = 0.02) {
    this.corners = corners;
    this.sampleRadius = sampleRadius;
  }

  recalibrate(corners: BoardCorners): void {
    this.corners = corners;
  }

  resetColorModel(): void {
    // Formerkennung lernt keine Farben.
  }

  detect(source: PixelSource, capturedAt: number): BoardObservation {
    const transform = createHomography(this.corners);
    const cells: CellObservation[][] = [];
    let confidenceSum = 0;

    for (let row = 0; row < TIC_TAC_TOE_LAYOUT.rows; row += 1) {
      const line: CellObservation[] = [];
      for (let col = 0; col < TIC_TAC_TOE_LAYOUT.cols; col += 1) {
        const size = cellSizeAt(transform, TIC_TAC_TOE_LAYOUT, row, col);
        const radius = Math.max(0, Math.min(size.width, size.height) * this.sampleRadius);
        const reading = classifyShape(source, transform, row, col, radius);
        confidenceSum += reading.confidence;
        line.push({ side: reading.side, confidence: reading.confidence, color: reading.color });
      }
      cells.push(line);
    }

    return {
      layout: TIC_TAC_TOE_LAYOUT,
      cells,
      confidence: confidenceSum / (TIC_TAC_TOE_LAYOUT.rows * TIC_TAC_TOE_LAYOUT.cols),
      capturedAt,
    };
  }
}

/* ------------------------------------------------------------------- KI */

export interface TicTacToeOdds {
  red: number;
  draw: number;
  yellow: number;
  /** Bester Zug (0..8) für die Seite am Zug. */
  bestIndex: number | null;
  /** Geschätzte Siegchance des besten Zuges in Prozent. */
  bestChance: number;
  finished: boolean;
  /** Ergebnis der Stellung: 1 = Seite am Zug gewinnt, 0 = Remis, -1 = verliert. */
  outcome: 1 | 0 | -1;
}

function other(side: Side): Side {
  return side === "red" ? "yellow" : "red";
}

/**
 * Minimax mit Alpha-Beta. Bewertet aus Sicht von `forSide`:
 * 1 = Sieg, 0 = Remis, -1 = Niederlage.
 */
function evaluate(
  board: TicTacToeBoard,
  toMove: Side,
  forSide: Side,
  alpha: number,
  beta: number,
): number {
  const winner = ticTacToeWinner(board);
  if (winner === "draw") return 0;
  if (winner !== null) return winner === forSide ? 1 : -1;

  const maximizing = toMove === forSide;
  let best = maximizing ? -Infinity : Infinity;

  for (let index = 0; index < board.length; index += 1) {
    if (board[index] !== null) continue;
    const next = ticTacToeMove(board, index, toMove);
    if (next === null) continue;
    const score = evaluate(next, other(toMove), forSide, alpha, beta);

    if (maximizing) {
      best = Math.max(best, score);
      alpha = Math.max(alpha, score);
    } else {
      best = Math.min(best, score);
      beta = Math.min(beta, score);
    }
    if (beta <= alpha) break;
  }

  return best;
}

/** Siegchance des Zuges, wenn beide Seiten optimal weiterspielen. */
function chanceOf(score: number): number {
  if (score > 0) return 100;
  if (score === 0) return 50;
  return 0;
}

export function estimateTicTacToeOdds(board: TicTacToeBoard, turn: Side): TicTacToeOdds {
  const winner = ticTacToeWinner(board);
  if (winner !== null) {
    if (winner === "draw") {
      return {
        red: 0,
        draw: 100,
        yellow: 0,
        bestIndex: null,
        bestChance: 0,
        finished: true,
        outcome: 0,
      };
    }
    return {
      red: winner === "red" ? 100 : 0,
      draw: 0,
      yellow: winner === "yellow" ? 100 : 0,
      bestIndex: null,
      bestChance: winner === turn ? 100 : 0,
      finished: true,
      outcome: winner === turn ? 1 : -1,
    };
  }

  let bestIndex: number | null = null;
  let bestScore = -Infinity;

  for (let index = 0; index < board.length; index += 1) {
    if (board[index] !== null) continue;
    const next = ticTacToeMove(board, index, turn);
    if (next === null) continue;
    const score = evaluate(next, other(turn), turn, -Infinity, Infinity);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  }

  const bestChance = chanceOf(bestScore);
  const winning = bestScore > 0;
  const forcingDraw = bestScore === 0;

  // Grobe Verteilung für die Anzeige: gewinnt die Seite mit perfektem Spiel,
  // ist der Sieg wahrscheinlich; ein erzwungenes Remis bleibt ein Remis.
  let red: number;
  let yellow: number;
  let draw: number;
  if (winning) {
    const winnerShare = 90;
    red = turn === "red" ? winnerShare : 0;
    yellow = turn === "yellow" ? winnerShare : 0;
    draw = 100 - winnerShare;
  } else if (forcingDraw) {
    draw = 100;
    red = 0;
    yellow = 0;
  } else {
    const winnerShare = 90;
    red = turn === "red" ? 0 : winnerShare;
    yellow = turn === "yellow" ? 0 : winnerShare;
    draw = 100 - winnerShare;
  }

  return {
    red,
    draw,
    yellow,
    bestIndex,
    bestChance,
    finished: false,
    outcome: bestScore > 0 ? 1 : bestScore === 0 ? 0 : -1,
  };
}

/** Züge in das API-Format von `POST /api/games/tictactoe/results` bringen. */
export function toTicTacToeMoves(moves: readonly TrackedMove[]) {
  return moves.map((move) => ({
    turn: move.turn,
    player: move.side,
    location: { x: move.location.x, y: move.location.y },
    payload: { cell: move.location.y * TIC_TAC_TOE_LAYOUT.cols + move.location.x },
  }));
}
