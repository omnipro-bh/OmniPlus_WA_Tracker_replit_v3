/**
 * Curated pastel label palette. Each preset is a soft background with a matching
 * dark text color and a slightly deeper border. `label.color` stores the `bg`
 * hex; the text/border are derived here so the DB keeps a single value.
 */
export type LabelColor = { bg: string; text: string; border: string };

export const LABEL_COLORS: LabelColor[] = [
  { bg: "#E0F2FE", text: "#0369A1", border: "#7DD3FC" }, // sky
  { bg: "#FFE4E6", text: "#BE123C", border: "#FECDD3" }, // rose
  { bg: "#FEF3C7", text: "#92400E", border: "#FDE68A" }, // amber
  { bg: "#D1FAE5", text: "#047857", border: "#A7F3D0" }, // emerald
  { bg: "#EDE9FE", text: "#6D28D9", border: "#DDD6FE" }, // violet
  { bg: "#F1F5F9", text: "#475569", border: "#E2E8F0" }, // slate
  { bg: "#E0E7FF", text: "#4338CA", border: "#C7D2FE" }, // indigo
  { bg: "#CFFAFE", text: "#0E7490", border: "#A5F3FC" }, // cyan
  { bg: "#FFEDD5", text: "#C2410C", border: "#FED7AA" }, // orange
  { bg: "#ECFCCB", text: "#4D7C0F", border: "#D9F99D" }, // lime
];

export const DEFAULT_LABEL_COLOR = LABEL_COLORS[0];

/** Resolve the text/border for a stored `label.color` (bg hex), or a neutral fallback. */
export function labelColorFor(color: string | null | undefined): LabelColor {
  const normalized = (color ?? "").trim().toLowerCase();
  return LABEL_COLORS.find((c) => c.bg.toLowerCase() === normalized) ?? DEFAULT_LABEL_COLOR;
}
