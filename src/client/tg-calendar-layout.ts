// Pure Outlook-style timeline layout & formatting helpers for `/tg/calendar` (DD-53).
// Leaf module: zero DOM, zero network — unit-tested directly in Vitest.

export interface TimelineSpan {
  id: string;
  startMin: number;
  endMin: number;
}

export interface PackedTimelineItem<T extends TimelineSpan> {
  item: T;
  column: number;
  columnCount: number;
}

/** Formats integer minutes after midnight (0..1440) as `HH:MM`. */
export function fmtMin(totalMin: number): string {
  const clamped = Math.max(0, Math.min(24 * 60, Math.round(totalMin)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Formats a minute duration compactly: `30m`, `1h`, `1h 30m`. */
export function fmtDurationMin(durationMin: number): string {
  const safe = Math.max(1, Math.round(durationMin));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

/**
 * Computes the visible hour bounds `[startHour, endHour]` for the vertical timeline.
 * Defaults to `07:00–20:00` (13 hours) and smoothly expands to include earlier/later events or open hours.
 */
export function computeTimelineHours(
  spans: readonly { startMin: number; endMin: number; isAllDay?: boolean }[],
  openWindows: readonly { startMin: number; endMin: number }[],
): { startHour: number; endHour: number } {
  let startHour = 7;
  let endHour = 20;
  for (const w of openWindows) {
    startHour = Math.min(startHour, Math.floor(w.startMin / 60));
    endHour = Math.max(endHour, Math.ceil(w.endMin / 60));
  }
  for (const s of spans) {
    if (s.isAllDay) continue;
    startHour = Math.min(startHour, Math.floor(Math.max(0, s.startMin) / 60));
    endHour = Math.max(endHour, Math.ceil(Math.min(24 * 60, s.endMin) / 60));
  }
  return {
    startHour: Math.max(0, Math.min(23, startHour)),
    endHour: Math.max(startHour + 1, Math.min(24, endHour)),
  };
}

/**
 * Outlook-style connected-cluster column packing for overlapping timeline items.
 * Items that never overlap stay full-width (`columnCount = 1`); colliding clusters split into equal columns.
 */
export function packOverlappingSpans<T extends TimelineSpan>(items: readonly T[]): PackedTimelineItem<T>[] {
  if (items.length === 0) return [];
  const sorted = [...items].sort((a, b) => a.startMin - b.startMin || b.endMin - a.endMin || a.id.localeCompare(b.id));

  // Group into overlap-connected clusters
  const clusters: T[][] = [];
  let current: T[] = [];
  let clusterEnd = -1;
  for (const item of sorted) {
    const effEnd = Math.max(item.endMin, item.startMin + 15);
    if (current.length === 0 || item.startMin < clusterEnd) {
      current.push(item);
      if (effEnd > clusterEnd) clusterEnd = effEnd;
    } else {
      clusters.push(current);
      current = [item];
      clusterEnd = effEnd;
    }
  }
  if (current.length > 0) clusters.push(current);

  const out: PackedTimelineItem<T>[] = [];
  for (const cluster of clusters) {
    const colEnds: number[] = [];
    const placed: Array<{ item: T; column: number }> = [];
    for (const item of cluster) {
      const effEnd = Math.max(item.endMin, item.startMin + 15);
      let col = colEnds.findIndex((end) => end <= item.startMin);
      if (col === -1) {
        col = colEnds.length;
        colEnds.push(effEnd);
      } else {
        colEnds[col] = effEnd;
      }
      placed.push({ item, column: col });
    }
    const columnCount = colEnds.length;
    for (const p of placed) {
      out.push({ item: p.item, column: p.column, columnCount });
    }
  }
  return out;
}

/** Picks a smart default `[startMin, endMin]` when the user taps the floating `+ Block busy` button. */
export function defaultCreateRange(args: {
  date: string;
  today: string;
  nowHostMin: number;
  freeGaps: readonly { startMin: number; endMin: number }[];
  openWindows: readonly { startMin: number; endMin: number }[];
}): { startMin: number; endMin: number } {
  if (args.freeGaps.length > 0) {
    const first = args.freeGaps[0];
    return {
      startMin: first.startMin,
      endMin: Math.min(first.endMin, first.startMin + 60),
    };
  }
  const baseStart = args.openWindows[0]?.startMin ?? 9 * 60;
  if (args.date === args.today) {
    const nextHalf = Math.ceil((args.nowHostMin + 1) / 30) * 30;
    const startMin = Math.min(23 * 60 + 30, Math.max(baseStart, nextHalf));
    const endMin = Math.min(24 * 60, startMin + 60);
    return { startMin, endMin };
  }
  return {
    startMin: baseStart,
    endMin: Math.min(24 * 60, baseStart + 60),
  };
}

/** Checks whether `[startMin, endMin)` overlaps any existing item on the selected day (for live sheet warnings). */
export function findMinuteOverlaps<T extends { startMin: number; endMin: number }>(
  startMin: number,
  endMin: number,
  items: readonly T[],
): T[] {
  if (endMin <= startMin) return [];
  return items.filter((item) => item.startMin < endMin && item.endMin > startMin);
}

/**
 * Clamps an initial `[startMin, endMin)` range passed into the Create Busy sheet without widening it
 * onto 30-minute boundaries (preserving exact gap starts/ends like `09:45–11:00` after a 45-min call).
 */
export function clampCreateRange(initialStartMin: number, initialEndMin: number): { startMin: number; endMin: number } {
  const startMin = Math.max(0, Math.min(24 * 60 - 15, Math.round(initialStartMin)));
  const endMin = Math.max(startMin + 15, Math.min(24 * 60, Math.round(initialEndMin)));
  return { startMin, endMin };
}
