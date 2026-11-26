/**
 * Online-only sync manager.
 * Periodically refreshes the local Zustand/server state.
 * No queue, no offline flush, no IndexedDB game tracking.
 */
import { api } from './api';
import { useAuthStore } from '../store/authStore';

// ── Cache refresh ─────────────────────────────────────────────────────────────

export async function refreshCache() {
  try {
    const res = await api.get('/users/me');
    const fresh = res.data?.data;
    if (fresh?.id) {
      const serverBalance = Number(fresh.balance ?? 0);
      useAuthStore.setState((state) => ({
        user: state.user ? { ...state.user, balance: serverBalance } : fresh,
      }));
    }
  } catch {}
}

// ── No-op stubs kept so imports elsewhere don't break ────────────────────────

export function isSyncing() { return false; }
export function isFlushInProgress() { return false; }
export function setGameSessionActive(_active: boolean) {}
export function isGameSessionActive() { return false; }
export function flushQueueOnly() { return Promise.resolve(); }
export function flushQueue() { return Promise.resolve(); }
export function syncWhenOnline() { return Promise.resolve(); }
export const _justFinishedIds = new Set<string>();

// ── Periodic balance refresh ──────────────────────────────────────────────────

const PERIODIC_SYNC_INTERVAL = 30_000;
const _INTERVAL_KEY = '__fidel_sync_interval__';

export function startPeriodicSync() {
  if ((window as any)[_INTERVAL_KEY]) return;
  (window as any)[_INTERVAL_KEY] = setInterval(async () => {
    if (!navigator.onLine) return;
    try { await refreshCache(); } catch {}
  }, PERIODIC_SYNC_INTERVAL);
}

export function stopPeriodicSync() {
  if ((window as any)[_INTERVAL_KEY]) {
    clearInterval((window as any)[_INTERVAL_KEY]);
    (window as any)[_INTERVAL_KEY] = null;
  }
}

if (typeof window !== 'undefined') {
  startPeriodicSync();
  window.addEventListener('offline', () => stopPeriodicSync());
  window.addEventListener('online', () => { startPeriodicSync(); refreshCache(); });
}
