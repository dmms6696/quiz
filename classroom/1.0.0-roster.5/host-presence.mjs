export const PRESENCE_LIFETIME_MS = 35000;

export function onlineStudents(timestamps, now) {
  return Object.entries(timestamps || {}).filter(([, value]) => Number.isFinite(value) && value <= now + 2000 && now - value < PRESENCE_LIFETIME_MS)
    .map(([id]) => id).sort();
}
