/**
 * hexColorWords — translate brand palette hex codes into color WORDS for
 * image-generation prompts so models do not render raw hex literals in imagery.
 *
 * Pure module — no I/O. Nearest-named-color by squared RGB distance over a
 * curated table. Deterministic: ties resolve to the first (lowest index) entry.
 */

type NamedColor = readonly [name: string, r: number, g: number, b: number];

// Order matters only for ties; keep coarse, brand-prompt-friendly names.
const NAMED_COLORS: readonly NamedColor[] = [
  ['black', 0, 0, 0],
  ['charcoal', 54, 54, 54],
  ['deep navy', 15, 23, 42], // slate-900 family — the #0F172A repro case
  ['navy blue', 0, 32, 91],
  ['royal blue', 65, 105, 225],
  ['sky blue', 135, 206, 235],
  ['teal', 0, 128, 128],
  ['emerald green', 0, 200, 130],
  ['forest green', 34, 90, 34],
  ['olive', 128, 128, 0],
  ['lime green', 190, 230, 60],
  ['golden yellow', 255, 200, 0],
  ['amber', 255, 165, 40],
  ['orange', 255, 120, 0],
  ['terracotta', 190, 100, 70],
  ['warm brown', 130, 80, 50],
  ['chocolate brown', 80, 50, 30],
  ['crimson red', 200, 30, 45],
  ['brick red', 155, 45, 40],
  ['maroon', 100, 20, 30],
  ['rose pink', 240, 140, 160],
  ['magenta', 200, 40, 160],
  ['purple', 115, 45, 160],
  ['violet', 150, 110, 220],
  ['lavender', 205, 190, 235],
  ['cream', 248, 242, 228],
  ['beige', 222, 208, 180],
  ['tan', 200, 170, 130],
  ['warm gray', 150, 145, 138],
  ['cool gray', 128, 132, 140],
  ['silver', 195, 198, 204],
  ['off-white', 246, 246, 244],
  ['white', 255, 255, 255],
] as const;

const HEX_RE = /^#[0-9A-Fa-f]{3,8}$/;

/** Parse #RGB / #RRGGBB / #RRGGBBAA (alpha ignored). Returns null if invalid. */
export function parseHex(hex: string): { r: number; g: number; b: number } | null {
  if (typeof hex !== 'string' || !HEX_RE.test(hex)) return null;
  let h = hex.slice(1);
  if (h.length === 3 || h.length === 4) {
    h = h
      .split('')
      .map(c => c + c)
      .join('');
  }
  if (h.length !== 6 && h.length !== 8) return null;
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16),
  };
}

/** Nearest curated color word for a hex code. Returns null for invalid input. */
export function hexToColorWord(hex: string): string | null {
  const rgb = parseHex(hex);
  if (!rgb) return null;
  let best = NAMED_COLORS[0][0];
  let bestDist = Infinity;
  for (const [name, r, g, b] of NAMED_COLORS) {
    const d = (rgb.r - r) ** 2 + (rgb.g - g) ** 2 + (rgb.b - b) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = name;
    }
  }
  return best;
}

/**
 * Palette hexes -> prompt-safe phrase ("deep navy and terracotta").
 * Deduplicates words, preserves order, drops invalid entries. Empty string
 * when nothing valid survives — callers treat that as "skip".
 */
export function describePalette(hexes: readonly string[]): string {
  const words: string[] = [];
  for (const hex of hexes) {
    const w = hexToColorWord(hex);
    if (w && !words.includes(w)) words.push(w);
  }
  return words.join(' and ');
}
