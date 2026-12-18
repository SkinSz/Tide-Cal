// Independent brute-force RFC 5545 reference (from RFC 5545 3.3.10 / 3.8.5.3 only; shares no code with Tide). Not a test file.
// ------------------------------------------------------------------ the reference
export const DAY = 86_400_000;
const WD = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const utc = (y: number, m: number, d: number): number => Date.UTC(y, m - 1, d);
const dim = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();

interface Rule { freq: string; interval: number; byday: string[]; bymonthday: number[]; bymonth: number[]; wkst: string; count: number | null; until: number | null }
function parse(rule: string): Rule {
  const r: Rule = { freq: "", interval: 1, byday: [], bymonthday: [], bymonth: [], wkst: "MO", count: null, until: null };
  for (const part of rule.split(";")) {
    const [k, v] = [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)];
    if (k === "FREQ") r.freq = v;
    else if (k === "INTERVAL") r.interval = +v;
    else if (k === "BYDAY") r.byday = v.split(",");
    else if (k === "BYMONTHDAY") r.bymonthday = v.split(",").map(Number);
    else if (k === "BYMONTH") r.bymonth = v.split(",").map(Number);
    else if (k === "WKST") r.wkst = v;
    else if (k === "COUNT") r.count = +v;
    else if (k === "UNTIL") r.until = utc(+v.slice(0, 4), +v.slice(4, 6), +v.slice(6, 8));
  }
  return r;
}
/** Does BYDAY entry (e.g. "MO", "1TU", "-1FR") select this day within its month (or year)? */
function bydayHit(entry: string, day: number, scope: "month" | "year"): boolean {
  const m = /^([+-]?\d+)?([A-Z]{2})$/.exec(entry)!;
  const d = new Date(day);
  if (WD[d.getUTCDay()] !== m[2]) return false;
  if (!m[1]) return true;
  const n = +m[1];
  const y = d.getUTCFullYear(), mo = d.getUTCMonth() + 1;
  const first = scope === "month" ? utc(y, mo, 1) : utc(y, 1, 1);
  const last = scope === "month" ? utc(y, mo, dim(y, mo)) : utc(y, 12, 31);
  const nth = Math.floor((day - first) / DAY / 7) + 1;
  const nthFromEnd = Math.floor((last - day) / DAY / 7) + 1;
  return n > 0 ? nth === n : nthFromEnd === -n;
}
const weekStart = (day: number, wkst: string): number => {
  const diff = (new Date(day).getUTCDay() - WD.indexOf(wkst) + 7) % 7;
  return day - diff * DAY;
};
function matches(r: Rule, start: number, day: number): boolean {
  if (day < start) return false;
  const s = new Date(start), d = new Date(day);
  const mDiff = (d.getUTCFullYear() - s.getUTCFullYear()) * 12 + d.getUTCMonth() - s.getUTCMonth();
  const monthOk = r.bymonth.length === 0 || r.bymonth.includes(d.getUTCMonth() + 1);
  switch (r.freq) {
    case "DAILY":
      if ((day - start) / DAY % r.interval !== 0) return false;
      return monthOk && (r.bymonthday.length === 0 || r.bymonthday.includes(d.getUTCDate())) && (r.byday.length === 0 || r.byday.some((e) => bydayHit(e, day, "month")));
    case "WEEKLY": {
      const weeks = (weekStart(day, r.wkst) - weekStart(start, r.wkst)) / DAY / 7;
      if (weeks % r.interval !== 0) return false;
      const days = r.byday.length ? r.byday : [WD[s.getUTCDay()]!];
      return monthOk && days.includes(WD[d.getUTCDay()]!) && (r.bymonthday.length === 0 || r.bymonthday.includes(d.getUTCDate()));
    }
    case "MONTHLY": {
      if (mDiff % r.interval !== 0 || !monthOk) return false;
      if (r.bymonthday.length) return r.bymonthday.includes(d.getUTCDate()) && (r.byday.length === 0 || r.byday.some((e) => bydayHit(e, day, "month")));
      if (r.byday.length) return r.byday.some((e) => bydayHit(e, day, "month"));
      return d.getUTCDate() === s.getUTCDate();
    }
    case "YEARLY": {
      if ((d.getUTCFullYear() - s.getUTCFullYear()) % r.interval !== 0) return false;
      const months = r.bymonth.length ? r.bymonth : r.bymonthday.length || r.byday.length ? [] : [s.getUTCMonth() + 1];
      if (months.length && !months.includes(d.getUTCMonth() + 1)) return false;
      if (r.bymonthday.length) return r.bymonthday.includes(d.getUTCDate());
      if (r.byday.length) return r.byday.some((e) => bydayHit(e, day, r.bymonth.length ? "month" : "year"));
      return d.getUTCDate() === s.getUTCDate();
    }
  }
  throw new Error(`reference: FREQ ${r.freq}`);
}
/** Dates (YYYYMMDD) the ORIGINAL rule selects from `start`, walking every day up to the end of year+yearsAhead. */
export function reference(rule: string, y: number, m: number, d: number, yearsAhead = 11): string[] {
  const r = parse(rule);
  const start = utc(y, m, d), end = utc(y + yearsAhead, 12, 31);
  const out: string[] = [];
  for (let day = start; day <= end; day += DAY) {
    if (r.until !== null && day > r.until) break;
    if (!matches(r, start, day)) continue;
    out.push(new Date(day).toISOString().slice(0, 10).replace(/-/g, ""));
    if (r.count !== null && out.length >= r.count) break;
  }
  return out;
}

