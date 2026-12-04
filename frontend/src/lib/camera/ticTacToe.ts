/**
 * Tic-Tac-Toe-Kamera-Bibliothek & KI-Analyse.
 *
 * Bietet Erkennung für ein 3x3-Spielfeld, Zellklassifikation, Move-Tracking,
 * sowie Monte-Carlo / Minimax-Analyse und Gewinnaussichten (WinOdds) für Tic Tac Toe.
 */

import type { Side } from "../types";
import type {
  BoardCorners,
  BoardLayout,
  BoardObservation,
  BoardState,
  CellObservation,
  PixelSource,
  TrackedMove,
  TrackerEvent,
  MoveTrackerOptions,
} from "./camera/types";
import { cellCenter, cellSizeAt, createHomography, scaleCorners } from "./camera/geometry";
import { classifyCell } from "./camera/detector";
import { MoveTracker } from "./camera/moveTracker";
import { TicTacToeBoard, TicTacToeCell, TICTACTOE_SIZE, TICTACTOE_CELLS, ticTacToeWinner, ticTacToeMove } from "../../games/logic/tictactoe";

export const TIC_TAC_TOE_LAYOUT: BoardLayout = { rows: 3, cols: 3 };

export function emptyTicTacToeGrid(): BoardState {
  return Array.from({ length: 3 }, () => Array<Side | null>(3).fill(null));
}

export function boardStateToTicTacToe(board: BoardState): TicTacToeBoard {
  const result: TicTacToeCell[] = [];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      result.push(board[r]?.[c] ?? null);
    }
  }
  return result;
}

export function ticTacToeToBoardState(ttt: TicTacToeBoard): BoardState {
  const state: BoardState = Array.from({ length: 3 }, () => Array<Side | null>(3).fill(null));
  for (let i = 0; i < ttt.length; i++) {
    const r = Math.floor(i / 3);
    const c = i % 3;
    state[r][c] = ttt[i];
  }
  return state;
}

export class TicTacToeDetector {
  readonly layout: BoardLayout = TIC_TAC_TOE_LAYOUT;
  private readonly corners: BoardCorners;
  private readonly sampleRadius: number;

  constructor(corners: BoardCorners, sampleRadius: number = 0.3) {
    this.corners = corners;
    this.sampleRadius = sampleRadius;
  }

  detect(source: PixelSource, capturedAt: number): BoardObservation {
    const homography = createHomography(this.corners, this.layout);
    const cells: CellObservation[][] = [];
    let totalConfidence = 0;
    let count = 0;

    for (let r = 0; r < 3; r++) {
      const rowCells: CellObservation[] = [];
      for (let c = 0; c < 3; c++) {
        const center = cellCenter(homography, r, c, this.layout);
        const radius = cellSizeAt(homography, r, c, this.layout) * this.sampleRadius;
        const color = source.averageColor(center.x, center.y, radius);
        const cellObs = classifyCell(color);
        rowCells.push(cellObs);
        totalConfidence += cellObs.confidence;
        count++;
      }
      cells.push(rowCells);
    }

    return {
      layout: this.layout,
      cells,
      confidence: count > 0 ? totalConfidence / count : 0,
      capturedAt,
    };
  }
}

export interface TicTacToeOdds {
  red: number;
  draw: number;
  yellow: number;
  bestIndex: number | null;
  bestChance: number;
  finished: boolean;
}

export function estimateTicTacToeOdds(board: TicTacToeBoard, turn: Side): TicTacToeOdds {
  const winner = ticTacToeWinner(board);
  if (winner !== null) {
    if (winner === "draw") {
      return { red: 0, draw: 100, yellow: 0, bestIndex: null, bestChance: 0, finished: true };
    }
    return {
      red: winner === "red" ? 100 : 0,
      draw: 0,
      yellow: winner === "yellow" ? 100 : 0,
      bestIndex: null,
      bestChance: winner === turn ? 100 : 0,
      finished: true,
    };
  }

  const emptyIndices = board
    .map((cell, idx) => (cell === null ? idx : -1))
    .filter((idx) => idx !== -1);

  if (emptyIndices.length === 0) {
    return { red: 0, draw: 100, yellow: 0, bestIndex: null, bestChance: 100, finished: true };
  }

  // Minimax evaluation for Tic Tac Toe
  let bestIndex = emptyIndices[0];
  let bestScore = -Infinity;

  for (const idx of emptyIndices) {
    const nextBoard = ticTacToeMove(board, idx, turn);
    if (!nextBoard) continue;
    const score = minimax(nextBoard, turn === "red" ? "yellow" : "red", false, -Infinity, Infinity);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = idx;
    }
  }

  // Convert minimax score (-1, 0, 1) to approximate percentages
  let red = 33.3;
  let yellow = 33.3;
  let draw = 33.4;

  if (bestScore > 0) {
    if (turn === "red") {
      red = 85;
      yellow = 5;
      draw = 10;
    } else {
      yellow = 85;
      red = 5;
      draw = 10;
    }
  } else if (bestScore < 0) {
    if (turn === "red") {
      red = 5;
      yellow = 85;
      draw = 10;
    } else {
      yellow = 5;
      red = 85;
      draw = 10;
    }
  } else {
    draw = 70;
    red = 15;
    yellow = 15;
  }

  return {
    red,
    draw,
    yellow,
    bestIndex,
    bestChance: bestScore > 0 ? 90 : bestScore === 0 ? 50 : 10,
    finished: false,
  };
}

function minimax(board: TicTacToeBoard, maximizingSide: Side, isMaximizing: boolean, alpha: number, beta: number): number {
  const win = ticTacToeWinner(board);
  if (win !== null) {
    if (win === "draw") return 0;
    return win === maximizingSide ? 1 : -1;
  }

  const emptyIndices = board
    .map((cell, idx) => (cell === null ? idx : -1))
    .filter((idx) => idx !== -1);

  if (isMaximizing) {
    let maxEval = -Infinity;
    for (const idx of emptyIndices) {
      const next = ticTacToeMove(board, idx, maximizingSide);
      if (!next) continue;
      const evaluation = minimax(board, maximizingSide, false, alpha, beta);
      maxEval = Math.max(maxEval, evaluation);
      alpha = Math.max(alpha, evaluation);
      if (beta <= alpha) break;
    }
    return maxEval;
  } else {
    let minEval = Infinity;
    const opponentSide = maximizingSide === "red" ? "yellow" : "red";
    for (const idx of emptyIndices) {
      const next = ticTacToeMove(board, idx, opponentSide);
      if (!next) continue;
      const evaluation = minimax(board, maximizingSide, true, alpha, beta);
      minEval = Math.min(minEval, evaluation);
      beta = Math.min(beta, evaluation);
      if (beta <= alpha) break;
    }
    return minEval;
  }
}

export function toTicTacToeMoves(moves: TrackedMove[]): any[] {
  return moves.map((m) => ({
    turn: m.turn,
    player: m.side,
    location: { x: m.location.x, y: m.location.y },
    payload: { cell: m.location.y * 3 + m.location.x },
  }));
}
