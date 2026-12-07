import type { Session } from './types.js';

export const MARKET_HOLIDAYS = new Set<string>([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19',
  '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18',
  '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
]);

export const EARLY_CLOSE_DAYS = new Set(['2026-11-27','2026-12-24','2027-11-26']);

const etFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export interface EtParts {
  date: string; 
  weekday: number; 
  minuteOfDay: number;
}

let cachedEtMs = Number.NaN;
let cachedEt: EtParts | undefined;

export function etParts(ms: number): EtParts {
  if (ms === cachedEtMs && cachedEt) return cachedEt;
  const parts = Object.fromEntries(etFormatter.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  cachedEtMs = ms;
  cachedEt = {
    date: `${parts['year']}-${parts['month']}-${parts['day']}`,
    weekday: WEEKDAYS[parts['weekday'] as string] ?? 0,
    minuteOfDay: Number(parts['hour']) * 60 + Number(parts['minute']),
  };
  return cachedEt;
}

function nextDate(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export function sessionAt(ms: number): Session {
  const { date, weekday, minuteOfDay: m } = etParts(ms);
  if (m >= 20 * 60) {
    
    if (weekday >= 0 && weekday <= 4) return MARKET_HOLIDAYS.has(nextDate(date)) ? 'closed' : 'overnight';
    return 'weekend';
  }
  if (weekday === 0 || weekday === 6) return 'weekend';
  if (MARKET_HOLIDAYS.has(date)) return 'closed';
  if (m < 4 * 60) return 'overnight';
  if (m < 9 * 60 + 30) return 'pre_market';
  if (EARLY_CLOSE_DAYS.has(date)) return m < 13 * 60 ? 'regular' : m < 17 * 60 ? 'after_hours' : 'closed';
  if (m < 16 * 60) return 'regular';
  return 'after_hours';
}

export function isTradable(session: Session, weekendTradingEnabled: boolean): boolean {
  if (session === 'weekend') return weekendTradingEnabled;
  return session === 'overnight' || session === 'pre_market' || session === 'after_hours';
}

export function regularCloseBefore(ms: number): string {
  
  let { date, minuteOfDay } = etParts(ms);
  let candidate = minuteOfDay >= (EARLY_CLOSE_DAYS.has(date) ? 13 : 16) * 60 ? date : previousDate(date);
  for (let i = 0; i < 10; i++) {
    const wd = new Date(`${candidate}T12:00:00Z`).getUTCDay();
    if (wd !== 0 && wd !== 6 && !MARKET_HOLIDAYS.has(candidate)) return candidate;
    candidate = previousDate(candidate);
  }
  return candidate;
}

function previousDate(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
