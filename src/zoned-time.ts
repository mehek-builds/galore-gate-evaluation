/** Resolve a local minute without guessing across a DST gap or fold. */
const formatters = new Map<string, Intl.DateTimeFormat>();

function zoneParts(ms: number, zone: string) {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formatters.set(zone, formatter);
  }
  return Object.fromEntries(formatter.formatToParts(new Date(ms)).map(part => [part.type, part.value]));
}

export function localParts(ms: number, zone: string) {
  const parts = zoneParts(ms, zone);
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function localOccurrence(date: string, minute: number, zone: string, fold: 'first' | 'second'): number | null {
  const nominal = Date.parse(`${date}T00:00:00Z`) + minute * 60000, offsets = new Set<number>();
  for (const hours of [-36, -12, 0, 12, 36]) {
    const sample = nominal + hours * 3600000, parts = localParts(sample, zone);
    offsets.add(Date.parse(`${parts.date}T00:00:00Z`) + parts.minute * 60000 - Math.floor(sample / 60000) * 60000);
  }
  const matches = [...offsets].map(offset => nominal - offset).filter(t => { const parts = localParts(t, zone); return parts.date === date && parts.minute === minute; }).sort((a, b) => a - b);
  return matches.length ? (fold === 'first' ? matches[0]! : matches.at(-1)!) : null;
}
