import OpeningHours from "opening_hours";
import tzlookup from "tz-lookup";

export type Occurrence = {
  start: string;
  end: string;
  local_date: string;
  local_start: string;
  local_end: string;
  timezone: string;
};

export type ScheduleInput = {
  lat: number;
  lon: number;
  opening_hours?: string | null;
  schedule_rules?: string | null;
  schedule?: string | null;
};

type ZonedParts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

const formatterCache = new Map<string, Intl.DateTimeFormat>();
const openingHoursCache = new Map<string, OpeningHours | null>();

function partsFormatter(tz: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatterCache.set(tz, formatter);
  }
  return formatter;
}

export function timezoneFor(lat: number, lon: number): string {
  try {
    return tzlookup(lat, lon) || "America/New_York";
  } catch {
    return "America/New_York";
  }
}

export function zonedParts(date: Date, tz: string): ZonedParts {
  const parts = partsFormatter(tz).formatToParts(date);
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== "literal") map[part.type] = Number.parseInt(part.value, 10);
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

function offsetMs(date: Date, tz: string): number {
  const p = zonedParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Convert a market-local wall-clock date/time to the real UTC instant. */
export function wallTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let offset = offsetMs(new Date(guess), tz);
  let ts = guess - offset;
  const secondOffset = offsetMs(new Date(ts), tz);
  if (secondOffset !== offset) {
    offset = secondOffset;
    ts = guess - offset;
  }
  return new Date(ts);
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function parseTime(value: string): [number, number] | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || "").trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 24 || minute < 0 || minute > 59) return null;
  return [hour, minute];
}

function parseRange(value: string): { start: [number, number]; end: [number, number] } | null {
  const match = /^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(String(value || "").trim());
  if (!match) return null;
  const start = parseTime(match[1]);
  const end = parseTime(match[2]);
  if (!start || !end) return null;
  return { start, end };
}

function dateKeyFromUtc(date: Date): string {
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

function makeOccurrence(
  tz: string,
  y: number,
  m: number,
  d: number,
  start: [number, number],
  end: [number, number],
): Occurrence {
  const startDate = wallTimeToUtc(y, m, d, start[0], start[1], tz);
  let endDate = wallTimeToUtc(y, m, d, end[0], end[1], tz);
  if (endDate.getTime() <= startDate.getTime()) {
    // Overnight (e.g. 22:00-02:00 or end 24:00) - end on the next local day.
    const next = new Date(Date.UTC(y, m - 1, d + 1));
    endDate = wallTimeToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), end[0], end[1], tz);
  }
  const sp = zonedParts(startDate, tz);
  const ep = zonedParts(endDate, tz);
  return {
    start: startDate.toISOString(),
    end: endDate.toISOString(),
    local_date: `${sp.year}-${pad(sp.month)}-${pad(sp.day)}`,
    local_start: `${pad(sp.hour)}:${pad(sp.minute)}`,
    local_end: `${pad(ep.hour)}:${pad(ep.minute)}`,
    timezone: tz,
  };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function weekdayOf(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function nthWeekdayDate(year: number, month: number, weekday: number, nth: number): number | null {
  if (nth === -1) {
    const last = daysInMonth(year, month);
    const diff = (weekdayOf(year, month, last) - weekday + 7) % 7;
    return last - diff;
  }
  const firstDow = weekdayOf(year, month, 1);
  const day = 1 + ((weekday - firstDow + 7) % 7) + (nth - 1) * 7;
  return day <= daysInMonth(year, month) ? day : null;
}

function monthRange(from: Date, to: Date): Array<{ year: number; month: number }> {
  const out: Array<{ year: number; month: number }> = [];
  let year = from.getUTCFullYear();
  let month = from.getUTCMonth() + 1;
  for (let i = 0; i < 36; i += 1) {
    out.push({ year, month });
    if (year > to.getUTCFullYear() || (year === to.getUTCFullYear() && month >= to.getUTCMonth() + 1)) break;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return out;
}

function customOccurrences(rule: any, tz: string, from: Date, to: Date, max: number): Occurrence[] {
  const out: Occurrence[] = [];
  const startZ = zonedParts(from, tz);
  const endZ = zonedParts(to, tz);
  const wallFrom = new Date(Date.UTC(startZ.year, startZ.month - 1, startZ.day - 1));
  const wallTo = new Date(Date.UTC(endZ.year, endZ.month - 1, endZ.day + 1));
  const add = (occ: Occurrence) => {
    const start = new Date(occ.start).getTime();
    if (start >= from.getTime() - 60_000 && start <= to.getTime() && out.length < max * 3) out.push(occ);
  };
  const kind = rule?.kind;

  if (kind === "monthly_second_weekend" || kind === "first_monday_week") {
    const times = rule.times || {};
    for (const { year, month } of monthRange(wallFrom, wallTo)) {
      let anchorDay: number;
      if (kind === "monthly_second_weekend") {
        const firstSat = nthWeekdayDate(year, month, 6, 1)!;
        anchorDay = firstSat + 7; // second Saturday; open Thu-Sun around it
      } else {
        anchorDay = nthWeekdayDate(year, month, 1, 1)!; // first Monday; open Thu-Sun before it
      }
      const offsets = kind === "monthly_second_weekend" ? [-2, -1, 0, 1] : [-4, -3, -2, -1];
      for (const offset of offsets) {
        const base = new Date(Date.UTC(year, month - 1, anchorDay + offset));
        const dow = base.getUTCDay();
        const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
        const range = parseRange(times[names[dow]] || "");
        if (!range) continue;
        add(makeOccurrence(tz, base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), range.start, range.end));
      }
    }
  } else if (kind === "nth_weekdays") {
    const months: number[] = Array.isArray(rule.months) && rule.months.length ? rule.months.map(Number) : [];
    const occurrences: any[] = Array.isArray(rule.occurrences) ? rule.occurrences : [];
    for (const { year, month } of monthRange(wallFrom, wallTo)) {
      if (months.length && !months.includes(month)) continue;
      for (const entry of occurrences) {
        const range = parseRange(`${entry.start}-${entry.end}`);
        if (!range) continue;
        const weekday = Number(entry.weekday);
        const nthList: number[] = Array.isArray(entry.nth) ? entry.nth.map(Number) : [Number(entry.nth ?? 1)];
        for (const nth of nthList) {
          const day = nthWeekdayDate(year, month, weekday, nth);
          if (!day) continue;
          add(makeOccurrence(tz, year, month, day, range.start, range.end));
        }
      }
    }
  } else if (kind === "weekly") {
    const range = parseRange(`${rule.start}-${rule.end}`);
    const days: number[] = Array.isArray(rule.days) ? rule.days.map(Number) : [];
    const months: number[] = Array.isArray(rule.months) && rule.months.length ? rule.months.map(Number) : [];
    const fromBound = typeof rule.from === "string" ? rule.from : "";
    const toBound = typeof rule.to === "string" ? rule.to : "";
    if (range) {
      for (let ts = wallFrom.getTime(); ts <= wallTo.getTime(); ts += 86400_000) {
        const d = new Date(ts);
        const key = dateKeyFromUtc(d);
        if (fromBound && key < fromBound) continue;
        if (toBound && key > toBound) continue;
        const dow = d.getUTCDay();
        const month = d.getUTCMonth() + 1;
        if (days.length && !days.includes(dow)) continue;
        if (months.length && !months.includes(month)) continue;
        add(makeOccurrence(tz, d.getUTCFullYear(), month, d.getUTCDate(), range.start, range.end));
      }
    }
  } else if (kind === "dates" && Array.isArray(rule.dates)) {
    for (const entry of rule.dates as any[]) {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(entry.date || ""));
      const range = parseRange(`${entry.start}-${entry.end}`);
      if (!match || !range) continue;
      add(makeOccurrence(tz, Number(match[1]), Number(match[2]), Number(match[3]), range.start, range.end));
    }
  }

  return out.sort((a, b) => a.start.localeCompare(b.start)).slice(0, max);
}

function getOpeningHours(expression: string): OpeningHours | null {
  const key = expression.trim();
  if (!key) return null;
  if (openingHoursCache.has(key)) return openingHoursCache.get(key) ?? null;
  let parsed: OpeningHours | null = null;
  try {
    parsed = new OpeningHours(key);
  } catch {
    parsed = null;
  }
  if (openingHoursCache.size > 600) openingHoursCache.clear();
  openingHoursCache.set(key, parsed);
  return parsed;
}

function openingHoursOccurrences(expression: string, tz: string, from: Date, to: Date, max: number): Occurrence[] {
  const oh = getOpeningHours(expression);
  if (!oh) return [];
  const fromZ = zonedParts(from, tz);
  const toZ = zonedParts(to, tz);
  // The process timezone is UTC (src/time.ts), so opening_hours produces Date objects
  // whose UTC fields are the market-local wall-clock components.
  const libFrom = new Date(Date.UTC(fromZ.year, fromZ.month - 1, fromZ.day - 2, 0, 0));
  const libTo = new Date(Date.UTC(toZ.year, toZ.month - 1, toZ.day + 2, 23, 59));
  let intervals: Array<[Date, Date]>;
  try {
    intervals = oh.getOpenIntervals(libFrom, libTo) as unknown as Array<[Date, Date]>;
  } catch {
    return [];
  }
  const out: Occurrence[] = [];
  for (const [s, e] of intervals) {
    const startDate = wallTimeToUtc(s.getUTCFullYear(), s.getUTCMonth() + 1, s.getUTCDate(), s.getUTCHours(), s.getUTCMinutes(), tz);
    let endDate = wallTimeToUtc(e.getUTCFullYear(), e.getUTCMonth() + 1, e.getUTCDate(), e.getUTCHours(), e.getUTCMinutes(), tz);
    if (endDate.getTime() <= startDate.getTime()) endDate = new Date(endDate.getTime() + 86400_000);
    if (startDate.getTime() < from.getTime() - 60_000 || startDate.getTime() > to.getTime()) continue;
    const sp = zonedParts(startDate, tz);
    const ep = zonedParts(endDate, tz);
    out.push({
      start: startDate.toISOString(),
      end: endDate.toISOString(),
      local_date: `${sp.year}-${pad(sp.month)}-${pad(sp.day)}`,
      local_start: `${pad(sp.hour)}:${pad(sp.minute)}`,
      local_end: `${pad(ep.hour)}:${pad(ep.minute)}`,
      timezone: tz,
    });
    if (out.length >= max) break;
  }
  return out;
}

/** Upcoming open occurrences for a market between two real instants. */
export function getOccurrences(market: ScheduleInput, from: Date, to: Date, max = 10): Occurrence[] {
  if (to.getTime() <= from.getTime() || max <= 0) return [];
  const tz = timezoneFor(market.lat, market.lon);
  const rules = (market.schedule_rules || "").trim();
  if (rules) {
    try {
      const parsed = JSON.parse(rules);
      return customOccurrences(parsed, tz, from, to, max);
    } catch {
      // fall through to opening_hours
    }
  }
  const expr = (market.opening_hours || "").trim();
  if (expr) return openingHoursOccurrences(expr, tz, from, to, max);
  return [];
}

export function nextOccurrence(market: ScheduleInput, from: Date = new Date(), lookaheadDays = 120): Occurrence | null {
  const to = new Date(from.getTime() + lookaheadDays * 86400_000);
  const list = getOccurrences(market, from, to, 1);
  return list[0] ?? null;
}

const dateFmtCache = new Map<string, Intl.DateTimeFormat>();
const timeFmtCache = new Map<string, Intl.DateTimeFormat>();

export function formatOccurrence(occ: Occurrence): string {
  let df = dateFmtCache.get(occ.timezone);
  if (!df) {
    df = new Intl.DateTimeFormat("en-US", { timeZone: occ.timezone, weekday: "short", month: "short", day: "numeric" });
    dateFmtCache.set(occ.timezone, df);
  }
  let tf = timeFmtCache.get(occ.timezone);
  if (!tf) {
    tf = new Intl.DateTimeFormat("en-US", { timeZone: occ.timezone, hour: "numeric", minute: "2-digit" });
    timeFmtCache.set(occ.timezone, tf);
  }
  const start = new Date(occ.start);
  const end = new Date(occ.end);
  return `${df.format(start)} · ${tf.format(start)}-${tf.format(end)}`;
}

export function zoneAbbreviation(occ: Occurrence): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: occ.timezone, timeZoneName: "short" }).formatToParts(new Date(occ.start));
    return parts.find((p) => p.type === "timeZoneName")?.value ?? "";
  } catch {
    return "";
  }
}
