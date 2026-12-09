/**
 * Gemeinsame Typen der Kamera-Bibliothek.
 *
 * Die Bibliothek ist bewusst spielunabhängig aufgebaut: Ein `BoardDetector`
 * liest aus einem Bild ein `BoardObservation`, der `MoveTracker` vergleicht
 * aufeinanderfolgende Beobachtungen und erzeugt daraus `TrackedMove`s. Für
 * Connect Four gibt es einen fertigen Detektor, weitere Spiele können einen
 * eigenen beisteuern.
 */

/** Eine der beiden Connect-Four-Seiten. */
export type Side = "red" | "yellow";

export interface Point {
  x: number;
  y: number;
}

/** Die vier Ecken des Spielfelds im Kamerabild, gegen den Uhrzeigersinn ab oben links. */
export interface BoardCorners {
  topLeft: Point;
  topRight: Point;
  bottomRight: Point;
  bottomLeft: Point;
}

export interface BoardLayout {
  rows: number;
  cols: number;
}

/** Brettzustand als [Zeile][Spalte]; Zeile 0 ist die oberste Reihe. */
export type BoardState = (Side | null)[][];

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export interface Hsv {
  h: number;
  s: number;
  v: number;
}

/** Ergebnis der Farbklassifikation einer einzelnen Zelle. */
export interface CellObservation {
  side: Side | null;
  /** 0..1 – Konfidenz für `side`; bei `null` heißt das "sicher leer". */
  confidence: number;
  color: Rgb;
}

/**
 * Die vom Detektor gelernten Farben. `empty` ist das leere Loch, `sides`
 * enthält je Seite die tatsächlich gemessene Steinfarbe. Die Oberfläche kann
 * damit beliebige Steinfarben beschriften und darstellen.
 */
export interface DetectedPalette {
  empty: Rgb | null;
  sides: Record<Side, Rgb | null>;
}

/** Optionaler Verweis auf das Bild, aus dem ein Zug erkannt wurde. */
export interface FrameReference {
  index?: number;
  offsetMs?: number;
  storageUri?: string;
}

/** Ein vollständig gelesenes Brett aus einem Kamerabild. */
export interface BoardObservation {
  layout: BoardLayout;
  cells: CellObservation[][];
  /** Durchschnittliche Konfidenz über alle Zellen. */
  confidence: number;
  /** Aufnahmezeitpunkt in Millisekunden seit Epoche. */
  capturedAt: number;
  frame?: FrameReference;
  /** Gelernte Farben der leeren Löcher und beider Seiten. */
  palette?: DetectedPalette;
}

/**
 * Minimale Bildabstraktion. Der Detektor braucht nur die durchschnittliche
 * Farbe eines kreisförmigen Ausschnitts – dadurch lässt sich die Erkennung in
 * Tests ohne Browser und ohne echte Kamera prüfen.
 */
export interface PixelSource {
  readonly width: number;
  readonly height: number;
  averageColor(x: number, y: number, radius: number): Rgb;
}

export interface BoardDetector {
  readonly layout: BoardLayout;
  detect(source: PixelSource, capturedAt: number): BoardObservation;
  /** Neue Ecken übernehmen, ohne gelernte Farben zu verlieren. */
  recalibrate?(corners: BoardCorners): void;
  /** Gelernte Farben verwerfen. */
  resetColorModel?(): void;
}

export interface ColorThresholds {
  /** Unter diesem Helligkeitswert gilt eine Zelle als leer. */
  emptyValue: number;
  /** Unter dieser Sättigung gilt eine Zelle als leer (grau/weiß/schwarz). */
  emptySaturation: number;
  /** Ab dieser Sättigung kann eine Zelle eine Spielfarbe sein. */
  minSaturation: number;
  /** Ab dieser Helligkeit kann eine Zelle eine Spielfarbe sein. */
  minValue: number;
  /** Hue-Mittelwert für Rot (0 = reines Rot). */
  redHue: number;
  /** Hue-Mittelwert für Gelb. */
  yellowHue: number;
  /** Hue-Mittelwert für Grün (gelb/grüne Steinsätze). */
  greenHue: number;
  /** Ab dieser Hue-Abweichung ist eine Farbe keiner Seite mehr zuzuordnen. */
  maxHueDistance: number;
}

/**
 * Einstellungen des adaptiven Farbmodells. Alle Werte sind optional; die
 * Standardwerte sind auf ein ruhiges Kamerabild mit 2–4 Bildern pro Sekunde
 * ausgelegt.
 */
export interface AdaptiveColorModelOptions {
  /**
   * Farbabstand (Delta E), um den eine neue Farbe die aktuelle Zuordnung einer
   * Zelle schlagen muss, bevor sie wechselt. Verhindert Flackern.
   */
  switchMargin?: number;
  /** Mindest-Farbabstand zum leeren Loch, damit eine Farbe als Stein zählt. */
  minChipDistance?: number;
  /** Glättung der Zellfarbe über die Zeit (0..1, höher = schneller). */
  smoothing?: number;
  /**
   * Ab diesem Farbabstand (Delta E) springt die geglättete Zellfarbe direkt
   * auf den neuen Wert. So reagiert ein neu gesetzter Stein sofort, während
   * kleines Rauschen weiterhin geglättet wird.
   */
  snapDistance?: number;
  /** Lernrate der gelernten Referenzfarben (0..1). */
  learningRate?: number;
  /** Lernrate der leeren Zelle (0..1). */
  emptyLearningRate?: number;
  /** So viele Frames muss ein Wechsel bestätigt werden. */
  confirmationFrames?: number;
  /** Ab diesem Farbabstand gilt eine Farbe als nicht mehr sicher zuordenbar. */
  maxMatchDistance?: number;
  /**
   * Beim ersten Frame nach dem Zurücksetzen das häufigste Loch als leer
   * annehmen. Sinnvoll, wenn die Kalibrierung auf dem leeren Brett passiert –
   * auch bei farbigen Löchern, die sonst wie Steine aussehen könnten.
   * Standard: `false`.
   */
  assumeEmptyFirstFrame?: boolean;
}

export interface ConnectFourDetectorOptions {
  corners: BoardCorners;
  layout?: BoardLayout;
  /**
   * Radius der Farbprobe als Anteil der kürzeren Zellkante.
   * 0.3 liest die Mitte eines Steins, ohne den Rand zu treffen.
   */
  sampleRadius?: number;
  thresholds?: Partial<ColorThresholds>;
  /**
   * Interne Seite, der grüne Steine zugeordnet werden. Standard: "red".
   * Die Oberfläche beschriftet diese Seite dann als "Grün"; die Datenhaltung
   * bleibt bei den bestehenden Seiten "red"/"yellow".
   */
  greenAs?: Side;
  /**
   * Spalten spiegeln. Nötig, wenn die Kamera das Brett von der anderen
   * Längsseite sieht oder das Vorschaubild gespiegelt ist.
   */
  flipX?: boolean;
  /**
   * Reihen spiegeln. Nötig, wenn die Kamera auf der Gegenseite steht: Aus
   * Sicht von Rot ist die unterste Reihe dann oben im Bild.
   */
  flipY?: boolean;
  /**
   * Adaptive Farberkennung: Die Steinfarben werden aus dem Bild gelernt,
   * statt feste Rot-/Gelb-/Grün-Bereiche zu erwarten. Standard: `true`.
   */
  adaptive?: boolean;
  /** Feineinstellung des adaptiven Farbmodells. */
  model?: AdaptiveColorModelOptions;
}

/** Ein aus dem Kamerabild abgeleiteter Zug. */
export interface TrackedMove {
  turn: number;
  side: Side;
  /** x = Spalte, y = Zeile (0 = oberste Reihe), wie bei `ConnectFourMove`. */
  location: Point;
  confidence: number;
  capturedAt: number;
  detectedAt: number;
  frame?: FrameReference;
}

export type TrackerEvent =
  | { type: "move"; move: TrackedMove; board: BoardState }
  | { type: "reset"; reason: "board-cleared" | "resync"; board: BoardState }
  | { type: "update"; board: BoardState; observation: BoardObservation };

export interface MoveTrackerOptions {
  layout?: BoardLayout;
  /** Mindestkonfidenz einer Zelle, damit eine Änderung zählt. Standard: 0.5. */
  minConfidence?: number;
  /** Gleiche Bilder in Folge, bevor eine Änderung übernommen wird. Standard: 2. */
  confirmationFrames?: number;
  /** Anteil geänderter Zellen, ab dem das Brett neu eingelesen wird. Standard: 0.5. */
  resetThreshold?: number;
  /**
   * true = Steine fallen nach unten (Vier Gewinnt): Ein Stein braucht Halt
   * darunter. false = freie Platzierung (Tic Tac Toe). Standard: true.
   */
  gravity?: boolean;
  /** Uhr für Tests; Standard ist `Date.now`. */
  now?: () => number;
}

export interface CameraCaptureOptions {
  deviceId?: string;
  facingMode?: "user" | "environment";
  width?: number;
  height?: number;
  /** Vorhandenes <video>-Element wiederverwenden (z. B. aus einem React-Ref). */
  video?: HTMLVideoElement;
}

export interface CameraMoveTrackerOptions {
  calibration: BoardCorners;
  layout?: BoardLayout;
  capture?: CameraCaptureOptions;
  /**
   * Eigener Detektor. Ohne diese Option wird der Connect-Four-Detektor
   * verwendet, der über `layout` auch andere Raster lesen kann.
   */
  createDetector?: (corners: BoardCorners, layout: BoardLayout | undefined) => BoardDetector;
  detection?: Omit<ConnectFourDetectorOptions, "corners" | "layout">;
  tracker?: MoveTrackerOptions;
  /** Aufnahmeintervall in ms. Standard: 500. 0 = nur manuell über `tick()`. */
  intervalMs?: number;
  onMove?: (move: TrackedMove) => void;
  onReset?: (event: Extract<TrackerEvent, { type: "reset" }>) => void;
  onUpdate?: (event: Extract<TrackerEvent, { type: "update" }>) => void;
  onError?: (error: Error) => void;
}
