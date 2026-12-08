/** Only the webview clock is fake. Host I/O and test polling use real time. */
export function requestClock() {
  let mono = 0, wall = Date.now(), sequence = 0;
  const timers = new Map();
  const fire = id => { const timer = timers.get(id); timers.delete(id); timer.callback(); };
  return {
    options: {
      performance: { now: () => mono },
      Date: class extends Date { static now() { return wall; } },
      setTimeout(callback, delay) { const id = ++sequence; timers.set(id, { callback, at: mono + delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
    },
    advance(ms) {
      const target = mono + ms;
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        wall += next[1].at - mono; mono = next[1].at; fire(next[0]);
      }
      wall += target - mono; mono = target;
    },
    suspend(wallStep, monoStep = wallStep) {
      wall += wallStep; mono += monoStep;
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (next) fire(next[0]);
    },
    get timers() { return timers.size; },
  };
}
