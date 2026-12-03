/** Resolve a local minute without guessing across a DST gap or fold. */
export function localParts(ms, zone) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map(v => [v.type, v.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute) };
}
export function localOccurrence(date, minute, zone, fold) {
    const nominal = Date.parse(`${date}T00:00:00Z`) + minute * 60000, offsets = new Set();
    for (const hours of [-36, -12, 0, 12, 36]) {
        const sample = nominal + hours * 3600000, p = localParts(sample, zone);
        offsets.add(Date.parse(`${p.date}T00:00:00Z`) + p.minute * 60000 - Math.floor(sample / 60000) * 60000);
    }
    const matches = [...offsets].map(offset => nominal - offset).filter(t => { const p = localParts(t, zone); return p.date === date && p.minute === minute; }).sort((a, b) => a - b);
    return matches.length ? (fold === 'first' ? matches[0] : matches.at(-1)) : null;
}
//# sourceMappingURL=zoned-time.js.map