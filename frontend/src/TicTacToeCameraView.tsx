/**
 * Tic-Tac-Toe-Einstieg für `/camera/tictactoe`.
 *
 * Die eigentliche Oberfläche ist das gemeinsame Kamera-Studio in
 * `CameraView`. Dort sind beide Spiele sichtbar; diese Ansicht wählt Tic Tac
 * Toe nur direkt vor.
 */

import CameraView from "./CameraView";

export default function TicTacToeCameraView() {
  return <CameraView initialGame="tictactoe" />;
}
