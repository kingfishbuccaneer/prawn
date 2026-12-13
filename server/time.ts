const HAS_OFFSET = /(Z|[+-]\d{2}:?\d{2})$/i;
const LOCAL_FORMAT = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

function offsetMsAt(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asIfUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return asIfUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Convert "YYYY-MM-DD HH:mm" in the given IANA timezone to a real Date. */
export function zonedLocalToDate(local: string, timeZone: string): Date | null {
  const m = LOCAL_FORMAT.exec(local.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  const naiveUtc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +(s ?? 0));
  try {
    let guess = naiveUtc - offsetMsAt(naiveUtc, timeZone);
    guess = naiveUtc - offsetMsAt(guess, timeZone); // second pass settles DST edges
    const result = new Date(guess);
    return Number.isNaN(result.getTime()) ? null : result;
  } catch {
    return null;
  }
}

/**
 * Parse an ISO string. If it carries no offset (no Z or +hh:mm), read it as
 * local time in `timeZone` instead of the server's timezone.
 */
export function parseIsoInZone(iso: string, timeZone: string): Date | null {
  const text = iso.trim();
  if (!text) return null;
  if (HAS_OFFSET.test(text)) {
    const d = new Date(text);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return zonedLocalToDate(text.replace(/\.\d+$/, ''), timeZone);
}

export function formatLocal(date: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}
