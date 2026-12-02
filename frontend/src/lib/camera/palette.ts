/**
 * Adaptive Farbpalette für die Kamera-Erkennung.
 *
 * Statt feste Rot-/Gelb-/Grün-Bereiche zu erwarten, lernt dieses Modul die
 * tatsächlichen Farben aus dem Kamerabild:
 *
 *  - Das leere Loch ist die häufigste Farbe, die nicht wie ein Spielstein
 *    aussieht.
 *  - Die beiden Steinfarben sind die beiden deutlich davon abweichenden
 *    Farbgruppen. Sie werden einmal einer Seite zugeordnet und behalten diese
 *    Zuordnung – auch wenn Licht oder Kameraposition leicht schwanken.
 *  - Jede Zelle wird über die Zeit geglättet; ein Wechsel wird erst nach
 *    mehreren bestätigten Frames übernommen. Dadurch entstehen keine
 *    Flacker-Züge bei Rauschen, Schatten oder kurzen Verdeckungen.
 *
 * Farbabstände werden in CIELAB gemessen. Das entspricht eher dem menschlichen
 * Sehen als reines RGB und trennt auch ähnliche Steinfarben zuverlässig.
 */

import { classifyColor, rgbToHsv } from "./color.ts";
import type {
  AdaptiveColorModelOptions,
  BoardLayout,
  CellObservation,
  DetectedPalette,
  Rgb,
  Side,
} from "./types";

export interface Lab {
  L: number;
  a: number;
  b: number;
}

interface ColorPoint {
  lab: Lab;
  rgb: Rgb;
}

interface Cluster {
  lab: Lab;
  rgb: Rgb;
  count: number;
}

interface Anchor {
  lab: Lab;
  rgb: Rgb;
}

interface CellState {
  /** Zeitlich geglättete Zellfarbe. */
  smoothed: Lab | null;
  /** Für diese Zelle gelernte Farbe des leeren Lochs. */
  empty: Lab | null;
  /** Aktuell übernommene Seite (null = leer). */
  committed: Side | null;
  /** Kandidat für einen noch nicht bestätigten Wechsel. */
  pending: Side | null;
  pendingCount: number;
}

const REFERENCE_X = 0.95047;
const REFERENCE_Y = 1;
const REFERENCE_Z = 1.08883;

const DEFAULT_OPTIONS: Required<AdaptiveColorModelOptions> = {
  switchMargin: 8,
  minChipDistance: 16,
  smoothing: 0.35,
  snapDistance: 25,
  learningRate: 0.03,
  emptyLearningRate: 0.15,
  confirmationFrames: 2,
  maxMatchDistance: 90,
  assumeEmptyFirstFrame: false,
};

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpLab(a: Lab, b: Lab, t: number): Lab {
  return {
    L: lerp(a.L, b.L, t),
    a: lerp(a.a, b.a, t),
    b: lerp(a.b, b.b, t),
  };
}

function lerpRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return {
    r: lerp(a.r, b.r, t),
    g: lerp(a.g, b.g, t),
    b: lerp(a.b, b.b, t),
  };
}

function linearize(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function labPivot(value: number): number {
  return value > 0.008856 ? Math.cbrt(value) : 7.787 * value + 16 / 116;
}

/** sRGB (0..255) nach CIELAB (D65). */
export function rgbToLab(rgb: Rgb): Lab {
  const r = linearize(rgb.r);
  const g = linearize(rgb.g);
  const b = linearize(rgb.b);

  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / REFERENCE_X;
  const y = (0.2126729 * r + 0.7151522 * g + 0.072175 * b) / REFERENCE_Y;
  const z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / REFERENCE_Z;

  const fx = labPivot(x);
  const fy = labPivot(y);
  const fz = labPivot(z);

  return {
    L: 116 * fy - 16,
    a: 500 * (fx - fy),
    b: 200 * (fy - fz),
  };
}

/** Euklidischer Abstand in CIELAB (Delta E 76). */
export function labDistance(a: Lab, b: Lab): number {
  return Math.hypot(a.L - b.L, a.a - b.a, a.b - b.b);
}

/** Farbe als `#rrggbb` für die Oberfläche. */
export function rgbToHex(rgb: Rgb): string {
  const hex = (value: number): string =>
    Math.round(Math.min(255, Math.max(0, value)))
      .toString(16)
      .padStart(2, "0");
  return `#${hex(rgb.r)}${hex(rgb.g)}${hex(rgb.b)}`;
}

/** Grobe, für Menschen lesbare deutsche Farbbezeichnung. */
export function describeRgb(rgb: Rgb): string {
  const { h, s, v } = rgbToHsv(rgb);

  if (v < 0.16) return "Schwarz";
  if (s < 0.14) {
    if (v > 0.86) return "Weiß";
    return v > 0.5 ? "Hellgrau" : "Grau";
  }

  if (h >= 15 && h < 50 && v < 0.52) return "Braun";
  if (h < 15 || h >= 345) return v < 0.5 ? "Dunkelrot" : "Rot";
  if (h < 40) return "Orange";
  if (h < 70) return v < 0.5 ? "Oliv" : "Gelb";
  if (h < 165) return v < 0.4 ? "Dunkelgrün" : "Grün";
  if (h < 195) return "Türkis";
  if (h < 255) return v < 0.4 ? "Dunkelblau" : "Blau";
  if (h < 300) return "Violett";
  return "Rosa";
}

/**
 * Prüft, ob eine Farbe plausibel ein Spielstein ist und nicht das Brett oder
 * ein leeres Loch. Die alten Schwellen helfen bei Rot/Gelb/Grün; für beliebige
 * Farben entscheidet die Sättigung.
 */
function looksLikeChip(rgb: Rgb): boolean {
  const classification = classifyColor(rgb);
  if (classification.side !== null && classification.confidence >= 0.5) return true;

  const hsv = rgbToHsv(rgb);
  return hsv.s >= 0.35 && hsv.v >= 0.12;
}

function hueAngle(lab: Lab): number {
  return ((Math.atan2(lab.b, lab.a) * 180) / Math.PI + 360) % 360;
}

function weightedMean(a: Cluster, b: Cluster): Cluster {
  const count = a.count + b.count;
  if (count === 0) return { lab: a.lab, rgb: a.rgb, count: 0 };
  return {
    lab: {
      L: (a.lab.L * a.count + b.lab.L * b.count) / count,
      a: (a.lab.a * a.count + b.lab.a * b.count) / count,
      b: (a.lab.b * a.count + b.lab.b * b.count) / count,
    },
    rgb: {
      r: (a.rgb.r * a.count + b.rgb.r * b.count) / count,
      g: (a.rgb.g * a.count + b.rgb.g * b.count) / count,
      b: (a.rgb.b * a.count + b.rgb.b * b.count) / count,
    },
    count,
  };
}

/**
 * Gruppiert Farbpunkte mit k-Means. Die Startpunkte werden über die größten
 * Abstände gewählt, damit das Ergebnis bei gleichem Bild reproduzierbar ist.
 */
function clusterPoints(points: ColorPoint[], maxClusters: number): Cluster[] {
  if (points.length === 0) return [];

  const target = Math.max(1, Math.min(maxClusters, points.length));
  const centers: ColorPoint[] = [points[0]];

  while (centers.length < target) {
    let farthest: ColorPoint | null = null;
    let farthestDistance = -1;

    for (const point of points) {
      let nearest = Number.POSITIVE_INFINITY;
      for (const center of centers) {
        nearest = Math.min(nearest, labDistance(point.lab, center.lab));
      }
      if (nearest > farthestDistance) {
        farthestDistance = nearest;
        farthest = point;
      }
    }

    // Weniger als 3 Delta E Unterschied: weitere Cluster wären nur Duplikate.
    if (farthest === null || farthestDistance < 3) break;
    centers.push(farthest);
  }

  const assignments = new Array<number>(points.length).fill(0);

  for (let iteration = 0; iteration < 10; iteration += 1) {
    let changed = false;

    for (let index = 0; index < points.length; index += 1) {
      let bestIndex = 0;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (let center = 0; center < centers.length; center += 1) {
        const distance = labDistance(points[index].lab, centers[center].lab);
        if (distance < bestDistance) {
          bestDistance = distance;
          bestIndex = center;
        }
      }
      if (assignments[index] !== bestIndex) {
        assignments[index] = bestIndex;
        changed = true;
      }
    }

    const buckets = centers.map(() => ({
      lab: { L: 0, a: 0, b: 0 },
      rgb: { r: 0, g: 0, b: 0 },
      count: 0,
    }));

    for (let index = 0; index < points.length; index += 1) {
      const bucket = buckets[assignments[index]];
      const point = points[index];
      bucket.lab.L += point.lab.L;
      bucket.lab.a += point.lab.a;
      bucket.lab.b += point.lab.b;
      bucket.rgb.r += point.rgb.r;
      bucket.rgb.g += point.rgb.g;
      bucket.rgb.b += point.rgb.b;
      bucket.count += 1;
    }

    for (let center = 0; center < centers.length; center += 1) {
      const bucket = buckets[center];
      if (bucket.count === 0) continue;
      centers[center] = {
        lab: {
          L: bucket.lab.L / bucket.count,
          a: bucket.lab.a / bucket.count,
          b: bucket.lab.b / bucket.count,
        },
        rgb: {
          r: bucket.rgb.r / bucket.count,
          g: bucket.rgb.g / bucket.count,
          b: bucket.rgb.b / bucket.count,
        },
      };
    }

    if (!changed) break;
  }

  const buckets = centers.map(() => ({
    lab: { L: 0, a: 0, b: 0 },
    rgb: { r: 0, g: 0, b: 0 },
    count: 0,
  }));

  for (let index = 0; index < points.length; index += 1) {
    const bucket = buckets[assignments[index]];
    const point = points[index];
    bucket.lab.L += point.lab.L;
    bucket.lab.a += point.lab.a;
    bucket.lab.b += point.lab.b;
    bucket.rgb.r += point.rgb.r;
    bucket.rgb.g += point.rgb.g;
    bucket.rgb.b += point.rgb.b;
    bucket.count += 1;
  }

  const clusters: Cluster[] = [];
  for (const bucket of buckets) {
    if (bucket.count === 0) continue;
    const cluster: Cluster = {
      lab: {
        L: bucket.lab.L / bucket.count,
        a: bucket.lab.a / bucket.count,
        b: bucket.lab.b / bucket.count,
      },
      rgb: {
        r: bucket.rgb.r / bucket.count,
        g: bucket.rgb.g / bucket.count,
        b: bucket.rgb.b / bucket.count,
      },
      count: bucket.count,
    };

    const duplicate = clusters.find((existing) => labDistance(existing.lab, cluster.lab) < 4);
    if (duplicate) {
      const merged = weightedMean(duplicate, cluster);
      duplicate.lab = merged.lab;
      duplicate.rgb = merged.rgb;
      duplicate.count = merged.count;
    } else {
      clusters.push(cluster);
    }
  }

  return clusters;
}

/**
 * Ordnet zwei unbekannte Farbgruppen den Seiten zu. Bekannte Rot-/Gelb-/Grün-
 * Töne werden bevorzugt; sonst entscheidet der Farbton auf dem Lab-Farbkreis.
 * Die Zuordnung ist deterministisch und bleibt danach fest.
 */
function assignInitialSides(clusters: Cluster[]): Partial<Record<Side, Cluster>> {
  if (clusters.length === 0) return {};

  if (clusters.length === 1) {
    const legacy = classifyColor(clusters[0].rgb);
    const side = legacy.side ?? "red";
    return { [side]: clusters[0] };
  }

  const [first, second] = clusters;
  const firstLegacy = classifyColor(first.rgb);
  const secondLegacy = classifyColor(second.rgb);

  if (
    firstLegacy.side !== null &&
    secondLegacy.side !== null &&
    firstLegacy.side !== secondLegacy.side
  ) {
    return { [firstLegacy.side]: first, [secondLegacy.side]: second };
  }

  if (firstLegacy.side !== null && secondLegacy.side === null) {
    const other: Side = firstLegacy.side === "red" ? "yellow" : "red";
    return { [firstLegacy.side]: first, [other]: second };
  }

  if (firstLegacy.side === null && secondLegacy.side !== null) {
    const other: Side = secondLegacy.side === "red" ? "yellow" : "red";
    return { [secondLegacy.side]: second, [other]: first };
  }

  const ordered = [first, second].sort((a, b) => hueAngle(a.lab) - hueAngle(b.lab));
  return { red: ordered[0], yellow: ordered[1] };
}

export interface AdaptiveColorModelResult {
  cells: CellObservation[][];
  palette: DetectedPalette;
}

/**
 * Zustandsbehaftetes Farbmodell für ein festes Brett. Ein Modell pro Detektor
 * und Kalibrierung; `reset()` startet das Lernen neu.
 */
export class AdaptiveColorModel {
  private readonly layout: BoardLayout;
  private readonly options: Required<AdaptiveColorModelOptions>;
  private cells: CellState[][];
  private emptyAnchor: Anchor | null = null;
  private sideAnchors: Record<Side, Anchor | null> = { red: null, yellow: null };
  private firstUpdate = true;

  constructor(layout: BoardLayout, options: AdaptiveColorModelOptions = {}) {
    this.layout = layout;
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.cells = this.createCells();
  }

  /** Gelernte Farben verwerfen; der nächste Frame beginnt von vorn. */
  reset(): void {
    this.cells = this.createCells();
    this.emptyAnchor = null;
    this.sideAnchors = { red: null, yellow: null };
    this.firstUpdate = true;
  }

  /**
   * Verarbeitet die rohen Zellfarben eines Frames und liefert die erkannten
   * Seiten samt gelernter Palette.
   */
  update(colors: Rgb[][]): AdaptiveColorModelResult {
    for (let row = 0; row < this.layout.rows; row += 1) {
      for (let col = 0; col < this.layout.cols; col += 1) {
        const state = this.cells[row][col];
        const lab = rgbToLab(colors[row][col]);
        if (state.smoothed === null) {
          state.smoothed = lab;
        } else if (labDistance(lab, state.smoothed) >= this.options.snapDistance) {
          // Ein Stein wurde gesetzt oder entfernt: sofort übernehmen.
          state.smoothed = lab;
        } else {
          state.smoothed = lerpLab(state.smoothed, lab, this.options.smoothing);
        }
      }
    }

    this.learnReferences(colors);

    const result: CellObservation[][] = [];

    for (let row = 0; row < this.layout.rows; row += 1) {
      const line: CellObservation[] = [];
      for (let col = 0; col < this.layout.cols; col += 1) {
        const state = this.cells[row][col];
        const lab = state.smoothed;
        if (lab === null) {
          line.push({ side: null, confidence: 0, color: colors[row][col] });
          continue;
        }

        const confidence = this.classify(state, lab);
        if (!this.firstUpdate) this.refine(state, lab, colors[row][col], confidence);
        line.push({ side: state.committed, confidence, color: colors[row][col] });
      }
      result.push(line);
    }

    this.firstUpdate = false;
    return { cells: result, palette: this.palette() };
  }

  private createCells(): CellState[][] {
    return Array.from({ length: this.layout.rows }, () =>
      Array.from({ length: this.layout.cols }, () => ({
        smoothed: null,
        empty: null,
        committed: null,
        pending: null,
        pendingCount: 0,
      })),
    );
  }

  /**
   * Lernt fehlende Referenzfarben. Das leere Loch wird nur einmal bestimmt;
   * die Seiten werden ergänzt, sobald eine neue Steinfarbe auftaucht.
   */
  private learnReferences(colors: Rgb[][]): void {
    // Bewusst die Rohfarben: Geglättete Zwischenwerte beim Fallen eines Steins
    // dürfen nicht als dritte Steinfarbe gelernt werden.
    const points: ColorPoint[] = [];
    for (let row = 0; row < this.layout.rows; row += 1) {
      for (let col = 0; col < this.layout.cols; col += 1) {
        const rgb = colors[row][col];
        points.push({ lab: rgbToLab(rgb), rgb });
      }
    }
    if (points.length === 0) return;

    if (this.emptyAnchor === null) {
      const clusters = clusterPoints(points, 3).sort((a, b) => b.count - a.count);
      if (this.firstUpdate && this.options.assumeEmptyFirstFrame) {
        // Die Kalibrierung passiert auf dem leeren Brett: Das häufigste Loch
        // ist die leere Zelle, auch wenn die Löcher farbig sind.
        this.emptyAnchor = { lab: clusters[0].lab, rgb: clusters[0].rgb };
      } else if (clusters.length === 1) {
        // Nur eine Farbe im Bild: Ist sie ein Stein, gibt es (noch) kein leeres
        // Loch zu lernen. Sonst ist sie das leere Brett.
        if (!looksLikeChip(clusters[0].rgb)) {
          this.emptyAnchor = { lab: clusters[0].lab, rgb: clusters[0].rgb };
        }
      } else {
        // Bevorzugt eine Farbe, die nicht wie ein Stein aussieht (dunkles Loch).
        // Sind die Löcher selbst farbig, ist die häufigste Farbe beim
        // Kalibrieren auf dem leeren Brett trotzdem das leere Loch.
        const empty = clusters.find((cluster) => !looksLikeChip(cluster.rgb)) ?? clusters[0];
        this.emptyAnchor = { lab: empty.lab, rgb: empty.rgb };
      }
    }

    if (this.sideAnchors.red !== null && this.sideAnchors.yellow !== null) return;

    const candidates = points.filter(
      (point) =>
        this.emptyAnchor === null ||
        labDistance(point.lab, this.emptyAnchor.lab) >= this.options.minChipDistance,
    );
    if (candidates.length === 0) return;

    const clusters = clusterPoints(candidates, 2).sort((a, b) => b.count - a.count);

    if (this.sideAnchors.red === null && this.sideAnchors.yellow === null) {
      const assignment = assignInitialSides(clusters);
      if (assignment.red) this.sideAnchors.red = { lab: assignment.red.lab, rgb: assignment.red.rgb };
      if (assignment.yellow) {
        this.sideAnchors.yellow = { lab: assignment.yellow.lab, rgb: assignment.yellow.rgb };
      }
      return;
    }

    const knownSide: Side = this.sideAnchors.red !== null ? "red" : "yellow";
    const missingSide: Side = knownSide === "red" ? "yellow" : "red";
    const knownAnchor = this.sideAnchors[knownSide];
    if (knownAnchor === null) return;

    let knownCluster: Cluster | null = null;
    let knownDistance = Number.POSITIVE_INFINITY;
    for (const cluster of clusters) {
      const distance = labDistance(cluster.lab, knownAnchor.lab);
      if (distance < knownDistance) {
        knownDistance = distance;
        knownCluster = cluster;
      }
    }

    // Nur ein klar passender Cluster darf die bekannte Seite nachjustieren.
    if (knownCluster !== null && knownDistance <= this.options.maxMatchDistance) {
      this.sideAnchors[knownSide] = {
        lab: lerpLab(knownAnchor.lab, knownCluster.lab, this.options.learningRate),
        rgb: lerpRgb(knownAnchor.rgb, knownCluster.rgb, this.options.learningRate),
      };
    }

    const fresh = clusters
      .filter(
        (cluster) =>
          cluster !== knownCluster &&
          labDistance(cluster.lab, knownAnchor.lab) >= this.options.minChipDistance,
      )
      .sort((a, b) => b.count - a.count)[0];

    if (fresh) {
      this.sideAnchors[missingSide] = { lab: fresh.lab, rgb: fresh.rgb };
    }
  }

  /**
   * Klassifiziert eine Zelle und übernimmt einen Wechsel nur, wenn er klar
   * besser passt und über mehrere Frames bestätigt wurde.
   */
  private classify(state: CellState, lab: Lab): number {
    const distances: Array<{ side: Side | null; distance: number }> = [];

    const emptyDistance = this.emptyDistance(state, lab);
    if (emptyDistance !== null) distances.push({ side: null, distance: emptyDistance });

    if (this.sideAnchors.red) {
      distances.push({ side: "red", distance: labDistance(lab, this.sideAnchors.red.lab) });
    }
    if (this.sideAnchors.yellow) {
      distances.push({ side: "yellow", distance: labDistance(lab, this.sideAnchors.yellow.lab) });
    }

    if (distances.length === 0) {
      state.committed = null;
      return 0;
    }

    distances.sort((a, b) => a.distance - b.distance);
    const best = distances[0];
    const target = best.side;

    if (this.firstUpdate) {
      state.committed = target;
      state.pending = null;
      state.pendingCount = 0;
    } else if (target !== state.committed) {
      if (state.pending !== target) {
        state.pending = target;
        state.pendingCount = 1;
      } else {
        state.pendingCount += 1;
      }

      const currentDistance = this.distanceFor(state, state.committed, lab);
      const clearlyBetter =
        currentDistance === null || best.distance + this.options.switchMargin < currentDistance;
      const confirmed = state.pendingCount >= this.options.confirmationFrames;

      if (clearlyBetter && confirmed) {
        state.committed = target;
        state.pending = null;
        state.pendingCount = 0;
      }
    } else {
      state.pending = null;
      state.pendingCount = 0;
    }

    const committedDistance = this.distanceFor(state, state.committed, lab);
    if (committedDistance === null) return 0;

    const otherDistance = distances
      .filter((entry) => entry.side !== state.committed)
      .reduce((minimum, entry) => Math.min(minimum, entry.distance), Number.POSITIVE_INFINITY);

    const separation = Number.isFinite(otherDistance)
      ? clamp01((otherDistance - committedDistance) / (otherDistance + committedDistance + 1e-6))
      : 1;
    const absolute = clamp01(1 - committedDistance / this.options.maxMatchDistance);

    return clamp01(separation * absolute);
  }

  private emptyDistance(state: CellState, lab: Lab): number | null {
    const distances: number[] = [];
    if (this.emptyAnchor) distances.push(labDistance(lab, this.emptyAnchor.lab));
    if (state.empty) distances.push(labDistance(lab, state.empty));
    if (distances.length === 0) return null;
    return Math.min(...distances);
  }

  private distanceFor(state: CellState, side: Side | null, lab: Lab): number | null {
    if (side === null) return this.emptyDistance(state, lab);
    const anchor = this.sideAnchors[side];
    return anchor === null ? null : labDistance(lab, anchor.lab);
  }

  /** Passt gelernte Farben langsam an das aktuelle Licht an. */
  private refine(state: CellState, lab: Lab, rgb: Rgb, confidence: number): void {
    if (state.committed === null && confidence >= 0.6) {
      state.empty = state.empty
        ? lerpLab(state.empty, lab, this.options.emptyLearningRate)
        : lab;
      if (this.emptyAnchor) {
        this.emptyAnchor = {
          lab: lerpLab(this.emptyAnchor.lab, lab, this.options.learningRate),
          rgb: lerpRgb(this.emptyAnchor.rgb, rgb, this.options.learningRate),
        };
      }
      return;
    }

    if (state.committed !== null && confidence >= 0.75) {
      const anchor = this.sideAnchors[state.committed];
      if (anchor) {
        this.sideAnchors[state.committed] = {
          lab: lerpLab(anchor.lab, lab, this.options.learningRate),
          rgb: lerpRgb(anchor.rgb, rgb, this.options.learningRate),
        };
      }
    }
  }

  private palette(): DetectedPalette {
    return {
      empty: this.emptyAnchor?.rgb ?? null,
      sides: {
        red: this.sideAnchors.red?.rgb ?? null,
        yellow: this.sideAnchors.yellow?.rgb ?? null,
      },
    };
  }
}
