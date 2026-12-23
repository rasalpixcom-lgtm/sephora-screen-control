// December 21–27, 2026, in Gulf Standard Time.
const christmasStart = Date.parse("2026-12-21T00:00:00+04:00");
const christmasEnd = Date.parse("2026-12-28T00:00:00+04:00");

export function isChristmasWeek() {
  const now = Date.now();
  return now >= christmasStart && now < christmasEnd;
}

export function subscribeChristmasWeek(callback: () => void) {
  let timer: number;
  const schedule = () => {
    const now = Date.now();
    const nextBoundary = now < christmasStart ? christmasStart : now < christmasEnd ? christmasEnd : Infinity;
    // Check for clock changes every minute, but wake at the exact seasonal boundary.
    timer = window.setTimeout(refresh, Math.min(60000, nextBoundary - now));
  };
  const refresh = () => {
    window.clearTimeout(timer);
    schedule();
    callback();
  };
  schedule();
  document.addEventListener("visibilitychange", refresh);
  return () => {
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", refresh);
  };
}
