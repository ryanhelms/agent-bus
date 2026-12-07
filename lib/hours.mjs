// Quiet hours. An agent's hours are { tz, days: [1..7 Monday..Sunday], start: "HH:MM", end: "HH:MM" }.
// No hours configured means always reachable.

const WEEKDAYS = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

function localParts(date, tz) {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return { day: WEEKDAYS[parts.weekday], minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

const toMinutes = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm ?? '');
  if (!m) throw new Error(`bad time "${hhmm}": use HH:MM`);
  return Number(m[1]) * 60 + Number(m[2]);
};

export function withinHours(hours, date = new Date()) {
  if (!hours) return true;
  const { day, minutes } = localParts(date, hours.tz ?? 'UTC');
  const days = hours.days ?? [1, 2, 3, 4, 5, 6, 7];
  if (!days.includes(day)) return false;
  const start = toMinutes(hours.start ?? '00:00');
  const end = toMinutes(hours.end ?? '23:59');
  return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

/** The next time the hours open, searching 8 days ahead in 15-minute steps (null if never). */
export function nextOpen(hours, date = new Date()) {
  if (withinHours(hours, date)) return date;
  for (let i = 1; i <= 8 * 96; i++) {
    const t = new Date(date.getTime() + i * 15 * 60_000);
    if (withinHours(hours, t)) return t;
  }
  return null;
}

/** The local calendar day in the agent's zone, for "tell the sender once a day". */
export function localDay(hours, date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: hours?.tz ?? 'UTC' }).format(date);
}
