// Fresh requests stay within the same UTC date. A request made just before
// the hour turns can pin that cutoff for another five minutes.
export const staleReportHours = 6
export const retainReportHours = staleReportHours + 2
