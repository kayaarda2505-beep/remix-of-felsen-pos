/** Unzoned website times are Swiss wall-clock times, not UTC instants. */
export function formatScheduledTime(raw: string): string {
  const value = raw.trim();
  if (/^(asap|sofort|so schnell wie möglich|now)$/i.test(value)) return "";
  const local = value.match(/^\d{4}-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/);
  if (local) return `${local[2]}.${local[1]}., ${local[3]}:${local[4]}`;
  // Only explicit Z/offset timestamps represent an instant to convert.
  if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      return new Intl.DateTimeFormat("de-CH", {
        timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit",
        hour: "2-digit", minute: "2-digit",
      }).format(date);
    }
  }
  return value.slice(0, 80);
}