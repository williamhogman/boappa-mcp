import { BoappaError } from './api.js'

// Boappa calendar and booking records place Swedish wall-clock fields in
// UTC positions. Feed scheduling, in contrast, takes a real instant.
const stockholm = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Stockholm',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

export function milliseconds(value: unknown): number {
  const ms =
    typeof value === 'string' || typeof value === 'number' ? new Date(value).valueOf() : NaN
  if (!Number.isFinite(ms)) throw new BoappaError('Boappa returned an invalid date.')
  return ms
}

export function asWallTime(ms: number) {
  const parts: Record<string, string> = {}
  for (const part of stockholm.formatToParts(ms)) parts[part.type] = part.value
  return Date.UTC(
    +parts.year!,
    Number(parts.month) - 1,
    +parts.day!,
    +parts.hour!,
    +parts.minute!,
    +parts.second!,
    new Date(ms).getUTCMilliseconds(),
  )
}

export function calendarTime(iso: string) {
  return new Date(asWallTime(milliseconds(iso))).toISOString()
}

export const localLabel = (wire: unknown) => new Date(milliseconds(wire)).toISOString().slice(0, 16)
export const localDay = (instant: unknown) =>
  new Date(asWallTime(milliseconds(instant))).toISOString().slice(0, 10)
