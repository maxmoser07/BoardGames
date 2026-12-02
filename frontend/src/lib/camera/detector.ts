/**
 * Connect-Four-Detektor.
 *
 * Der Detektor liest die Farbe in der Mitte jeder Zelle. Die Zellmitten werden
 * über die kalibrierten Ecken und eine Homographie aus dem Kamerabild
 * berechnet – dadurch funktionieren auch leicht schräge Aufnahmen.
 *
 * Für jede Zelle werden mehrere kleine Proben rings um die Mitte gemessen und
 * zum Median zusammengefasst. Das unterdrückt Glanzlichter, Schatten und
 * einzelne fehlerhafte Pixel. Die eigentliche Farbzuordnung übernimmt das
 * adaptive Modell in `palette.ts`: Es lernt die tatsächlichen Steinfarben und
 * hält die Zuordnung über die Zeit stabil.
 */

import { classifyColor } from "./color.ts";
import { cellCenter, cellSizeAt, createHomography, type Homography } from "./geometry.ts";
import { AdaptiveColorModel } from "./palette.ts";
import type {
  BoardCorners,
  BoardDetector,
  BoardLayout,
  BoardObservation,
  CellObservation,
  ColorThresholds,
  ConnectFourDetectorOptions,
  PixelSource,
  Rgb,
  Side,
} from "./types";

export const CONNECT_FOUR_LAYOUT: BoardLayout = { rows: 6, cols: 7 };

/**
 * Relative Probenpunkte innerhalb einer Zelle. Der äußerste Punkt liegt bei
 * 0.55 · Radius, der Probenkreis bei 0.34 · Radius – zusammen bleibt die
 * Messung sicher innerhalb eines Steins.
 */
const SAMPLE_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [0.55, 0],
  [-0.55, 0],
  [0, 0.55],
  [0, -0.55],
  [0.38, 0.38],
  [-0.38, 0.38],
  [0.38, -0.38],
  [-0.38, -0.38],
];

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

/** Kanalweiser Median mehrerer Farbproben. */
function medianRgb(samples: Rgb[]): Rgb {
  if (samples.length === 0) return { r: 0, g: 0, b: 0 };
  if (samples.length === 1) return samples[0];
  return {
    r: median(samples.map((sample) => sample.r)),
    g: median(samples.map((sample) => sample.g)),
    b: median(samples.map((sample) => sample.b)),
  };
}

export class ConnectFourDetector implements BoardDetector {
  readonly layout: BoardLayout;
  private transform: Homography;
  private readonly sampleRadius: number;
  private readonly thresholds: Partial<ColorThresholds>;
  private readonly greenAs: Side;
  private readonly flipX: boolean;
  private readonly flipY: boolean;
  private readonly model: AdaptiveColorModel | null;

  constructor(options: ConnectFourDetectorOptions) {
    this.layout = options.layout ?? CONNECT_FOUR_LAYOUT;
    this.transform = createHomography(options.corners);
    this.sampleRadius = options.sampleRadius ?? 0.3;
    this.thresholds = options.thresholds ?? {};
    this.greenAs = options.greenAs ?? "red";
    this.flipX = options.flipX ?? false;
    this.flipY = options.flipY ?? false;
    this.model =
      (options.adaptive ?? true)
        ? new AdaptiveColorModel(this.layout, options.model)
        : null;
  }

  /**
   * Neue Ecken übernehmen, ohne die gelernten Farben zu verlieren. So bleibt
   * das Tracking stabil, wenn das Raster während der Partie nachjustiert wird.
   */
  recalibrate(corners: BoardCorners): void {
    this.transform = createHomography(corners);
  }

  /** Gelernte Steinfarben verwerfen und neu lernen. */
  resetColorModel(): void {
    this.model?.reset();
  }

  detect(source: PixelSource, capturedAt: number): BoardObservation {
    const raw: Rgb[][] = Array.from({ length: this.layout.rows }, () =>
      Array<Rgb>(this.layout.cols),
    );

    for (let imageRow = 0; imageRow < this.layout.rows; imageRow += 1) {
      for (let imageCol = 0; imageCol < this.layout.cols; imageCol += 1) {
        const center = cellCenter(this.layout, imageRow, imageCol);
        const point = this.transform.pointAt(center.x, center.y);
        const size = cellSizeAt(this.transform, this.layout, imageRow, imageCol);
        const cell = Math.min(size.width, size.height);
        raw[imageRow][imageCol] = this.sample(source, point.x, point.y, cell);
      }
    }

    if (this.model !== null) {
      return this.detectAdaptive(raw, capturedAt);
    }

    return this.detectLegacy(raw, capturedAt);
  }

  private detectAdaptive(raw: Rgb[][], capturedAt: number): BoardObservation {
    const { cells: modelCells, palette } = this.model!.update(raw);
    const cells: CellObservation[][] = Array.from({ length: this.layout.rows }, () =>
      Array<CellObservation>(this.layout.cols),
    );
    let confidenceSum = 0;

    for (let imageRow = 0; imageRow < this.layout.rows; imageRow += 1) {
      for (let imageCol = 0; imageCol < this.layout.cols; imageCol += 1) {
        const row = this.flipY ? this.layout.rows - 1 - imageRow : imageRow;
        const col = this.flipX ? this.layout.cols - 1 - imageCol : imageCol;
        const cell = modelCells[imageRow][imageCol];
        cells[row][col] = cell;
        confidenceSum += cell.confidence;
      }
    }

    const cellCount = this.layout.rows * this.layout.cols;
    return {
      layout: this.layout,
      cells,
      confidence: cellCount === 0 ? 0 : confidenceSum / cellCount,
      capturedAt,
      palette,
    };
  }

  private detectLegacy(raw: Rgb[][], capturedAt: number): BoardObservation {
    const cells: CellObservation[][] = Array.from({ length: this.layout.rows }, () =>
      Array<CellObservation>(this.layout.cols),
    );
    let confidenceSum = 0;

    for (let imageRow = 0; imageRow < this.layout.rows; imageRow += 1) {
      for (let imageCol = 0; imageCol < this.layout.cols; imageCol += 1) {
        const color = raw[imageRow][imageCol];
        const classification = classifyColor(color, {
          ...this.thresholds,
          greenAs: this.greenAs,
        });

        const row = this.flipY ? this.layout.rows - 1 - imageRow : imageRow;
        const col = this.flipX ? this.layout.cols - 1 - imageCol : imageCol;
        cells[row][col] = {
          side: classification.side,
          confidence: classification.confidence,
          color,
        };
        confidenceSum += classification.confidence;
      }
    }

    const cellCount = this.layout.rows * this.layout.cols;
    return {
      layout: this.layout,
      cells,
      confidence: cellCount === 0 ? 0 : confidenceSum / cellCount,
      capturedAt,
    };
  }

  /**
   * Robuste Farbprobe: mehrere kleine Kreise um die Zellmitte, danach der
   * Median je Kanal. Das ist deutlich ruhiger als ein einzelner Mittelwert.
   */
  private sample(source: PixelSource, x: number, y: number, cell: number): Rgb {
    const radius = Math.max(1, this.sampleRadius * cell);

    // Bei sehr kleinen Zellen ist nur eine Probe sinnvoll.
    if (cell < 6) {
      return source.averageColor(x, y, radius);
    }

    const subRadius = Math.max(1, radius * 0.34);
    const samples = SAMPLE_OFFSETS.map(([dx, dy]) =>
      source.averageColor(x + dx * radius, y + dy * radius, subRadius),
    );
    return medianRgb(samples);
  }
}
