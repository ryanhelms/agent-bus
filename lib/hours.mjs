// Work windows use local calendar days. An overnight window belongs to the day it starts.
const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
const formats = new Map();
function wallTime(time, tz) {
  let fmt = formats.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formats.set(tz, fmt);
  }
  const p = Object.fromEntries(fmt.formatToParts(time).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
}

function minuteOf(value, { allowEndOfDay = false } = {}) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!m) throw new Error(`bad time "${value}": use HH:MM`);
  const hour = +m[1];
  const minute = +m[2];
  if (allowEndOfDay && hour === 24 && minute === 0) return 24 * 60;
  if (hour > 23 || minute > 59) throw new Error(`bad time "${value}": use HH:MM`);
  return hour * 60 + minute;
}

export function withinHours(hours, date = new Date()) {
  if (!hours) return true;
  const wall = new Date(wallTime(date, hours.tz ?? 'UTC'));
  const day = wall.getUTCDay() || 7;
  const minutes = wall.getUTCHours() * 60 + wall.getUTCMinutes();
  const start = minuteOf(hours.start ?? '00:00');
  const end = minuteOf(hours.end ?? '24:00', { allowEndOfDay: true });
  const days = hours.days ?? [1, 2, 3, 4, 5, 6, 7];
  if (start <= end) return days.includes(day) && start <= minutes && minutes < end;
  return (minutes >= start && days.includes(day)) || (minutes < end && days.includes(day === 1 ? 7 : day - 1));
}

export function nextOpen(hours, date = new Date()) {
  if (withinHours(hours,date)) return date;
  const tz = hours.tz ?? 'UTC';
  const start = minuteOf(hours.start ?? '00:00');
  const now = Math.floor(date.getTime()/MINUTE)*MINUTE;
  const offset = t => wallTime(t,tz)-t;
  const offsets = new Set([offset(now)]);
  const candidates = new Set();
  // Include the first real minute after a clock change, including a skipped opening.
  for (let left=now, right=now+DAY/2; right<=now+9*DAY; left=right,right+=DAY/2) {
    const after = offset(right);
    if (offset(left) !== after) {
      let lo = left, hi = right;
      while (hi-lo>MINUTE) {
        const mid=Math.floor((lo+hi)/(2*MINUTE))*MINUTE;
        if (offset(mid)===after) hi=mid; else lo=mid;
      }
      candidates.add(hi);
    }
    offsets.add(after);
  }
  const midnight = Math.floor(wallTime(now,tz)/DAY)*DAY;
  for (let d=0;d<=8;d++) for (const off of offsets) candidates.add(midnight+d*DAY+start*MINUTE-off);
  for (const instant of [...candidates].sort((a,b)=>a-b)) {
    if (instant>now && withinHours(hours,new Date(instant))) return new Date(instant);
  }
  return null;
}

export function localDay(hours, date = new Date()) {
  return new Date(wallTime(date,hours?.tz ?? 'UTC')).toISOString().slice(0,10);
}
