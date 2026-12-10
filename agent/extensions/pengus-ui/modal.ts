import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  backgroundAnsi,
  foregroundAnsi,
  mixColors,
  parseColor,
  stripTerminalSequences,
  styleTextWithAnsi,
  truncateToWidth,
  type OverlayOptions,
} from "@earendil-works/pi-tui";

export const SHELL_MODAL = Symbol.for("pengus-shell:modal");
const MAX_HEIGHT_PERCENT = 90;
export const MODAL_OPTIONS = {
  width: "80%",
  maxHeight: `${MAX_HEIGHT_PERCENT}%`,
  margin: { left: 1, right: 1, top: 1, bottom: 1 },
} satisfies OverlayOptions;

export function modalHeight(rows: number): number {
  return Math.max(1, Math.min(rows - 2, Math.floor(rows * MAX_HEIGHT_PERCENT / 100)));
}

const base = parseColor("#101015");

export function modalBackdrop(lines: readonly string[], width: number, height: number, theme: Theme): string[] {
  const start = Math.max(0, lines.length - height);
  const mode = theme.getColorMode();
  const background = mixColors(base, theme.colors.userMessageBg, 0.24);
  const bg = backgroundAnsi(background, mode);
  const fg = foregroundAnsi(mixColors(background, theme.colors.text, 0.30), mode);
  const dimmed = Array.from({ length: height }, (_, row) => {
    const plain = stripTerminalSequences(lines[start + row] ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, "");
    return styleTextWithAnsi(truncateToWidth(plain, width, "", true), fg, bg, {});
  });
  return [...lines.slice(0, start), ...dimmed];
}
