/** Exclusive upper bound shared by hourly reporting surfaces. */
export function completedHour(now: Date): Date {
  return new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000)
}
