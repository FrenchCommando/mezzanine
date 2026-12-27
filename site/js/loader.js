// One refresh loop: keeps a snapshot for a changing set of stops fresh while
// its view is on screen. The network only ever replaces the snapshot.
export const REFRESH_EVERY_S = 30;
const MAX_BACKOFF_S = 60;        // short: the bad Wi-Fi may drop at any moment

export function createLoader({ wanted, fetchSnapshot, onChange }) {
  const loader = { snapshot: null, loading: false, lastError: null };
  let failures = 0, again = false, timer = null;

  const hasWork = () => { const stops = wanted(); return Boolean(stops && stops.stations.length + stops.buses.length); };

  // Every 30 s while wanted and on screen, 60 s after a failure.
  loader.schedule = () => {
    clearTimeout(timer);
    if (document.visibilityState !== 'visible' || !hasWork()) return;
    timer = setTimeout(loader.run, Math.min(REFRESH_EVERY_S * 2 ** failures, MAX_BACKOFF_S) * 1000);
  };
  loader.stop = () => clearTimeout(timer);

  loader.run = async () => {
    if (!hasWork()) return;
    // Asked while a request is in flight (stop added, network back): that
    // request may be hanging or outdated, so go again as soon as it ends.
    if (loader.loading) { again = true; return; }
    loader.loading = true;
    onChange();
    try {
      loader.snapshot = await fetchSnapshot(wanted());
      loader.lastError = null;
      failures = 0;
    } catch (error) {
      loader.lastError = error.message;
      failures += 1;
    } finally {
      loader.loading = false;
      onChange();
      if (again) {
        again = false;
        failures = 0;
        loader.run();
      } else loader.schedule();
    }
  };
  loader.retryNow = () => { failures = 0; loader.run(); };

  loader.age = () => (loader.snapshot ? (Date.now() - loader.snapshot.fetchedAt) / 1000 : Infinity);
  // Does the snapshot answer for all of these stops?
  loader.covers = ({ stations = [], buses = [] }) => {
    if (!loader.snapshot) return false;
    const loaded = new Set([...loader.snapshot.stations, ...(loader.snapshot.buses ?? [])]);
    return [...stations, ...buses].every((stop) => loaded.has(stop));
  };
  return loader;
}
