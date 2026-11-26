import { create } from 'zustand';
import { authApi, api } from '../services/api';

interface User {
  id: string;
  username: string;
  email: string;
  role: string;
  balance?: number;
  firstName?: string;
  lastName?: string;
  paymentType?: string;
  status?: string;
  cartelaBonusEnabled?: boolean;
  assignedVoice?: string;
  allowedPatterns?: string[] | null;
}

interface AuthState {
  user: User | null;
  loading: boolean;
  initialized: boolean;
  // kept for API compatibility — always false in online-only mode
  negativeBalance: boolean;
  lastPositiveBalance: number | null;
  swReady: boolean;
  login: (identifier: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  fetchMe: (options?: { localOnly?: boolean }) => Promise<void>;
  refreshBalance: () => Promise<void>;
  adjustUserBalance: (delta: number) => void;
  dismissSwReady: () => void;
  setNegativeBalance: (val: boolean) => void;
  setLastPositiveBalance: (val: number) => void;
}

const VALID_VOICES = [
  'boy sound','boy simpol','boy with symbol','boy1 sound',
  'girl sound','girl 1','girl oro','men arada','men gold',
  'men tigrina','hp sound','double sound',
];

function applyAssignedVoice(assignedVoice: string | undefined) {
  if (!assignedVoice || !VALID_VOICES.includes(assignedVoice)) return;
  const existing = localStorage.getItem('game-settings');
  const parsed = existing ? (() => { try { return JSON.parse(existing); } catch { return null; } })() : null;
  if (!parsed?.state?.voice) {
    localStorage.setItem('game-settings', JSON.stringify({ state: { voice: assignedVoice, autoCallInterval: 5 }, version: 0 }));
  }
}

// No-op kept for import compatibility with sync.ts
export function isNegativeBalanceLocked(): boolean { return false; }
export function applyNegativeBalanceCheck() { return false; }

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  loading: false,
  initialized: false,
  negativeBalance: false,
  lastPositiveBalance: null,
  swReady: false,

  login: async (identifier, password) => {
    set({ loading: true });
    try {
      const res = await authApi.login({ identifier, password });
      const { user, accessToken, refreshToken } = res.data.data;
      if (accessToken) localStorage.setItem('access_token', accessToken);
      if (refreshToken) localStorage.setItem('refresh_token', refreshToken);

      // Apply admin-assigned voice if set
      const defaultVoice = localStorage.getItem(`default_voice_${user.username}`);
      if (defaultVoice && VALID_VOICES.includes(defaultVoice)) {
        localStorage.removeItem(`default_voice_${user.username}`);
        localStorage.setItem('game-settings', JSON.stringify({ state: { voice: defaultVoice, autoCallInterval: 5 }, version: 0 }));
      } else {
        applyAssignedVoice(user.assignedVoice);
      }

      // Download voice sounds in the background — don't block login
      if (user.role !== 'admin' && user.role !== 'agent') {
        const { downloadVoiceSounds } = await import('../services/db');
        const currentVoice = (() => {
          try {
            const s = localStorage.getItem('game-settings');
            const v = s ? JSON.parse(s)?.state?.voice : null;
            return VALID_VOICES.includes(v) ? v : 'boy sound';
          } catch { return 'boy sound'; }
        })();
        downloadVoiceSounds(currentVoice).catch(() => {});
      }

      set({ user, loading: false, initialized: true });
    } catch (err) {
      set({ loading: false });
      throw err;
    }
  },

  logout: async () => {
    try { await authApi.logout(); } catch {}
    localStorage.removeItem('access_token');
    localStorage.removeItem('refresh_token');
    set({ user: null, initialized: false });
    window.location.href = '/login';
  },

  fetchMe: async (options) => {
    if (options?.localOnly) {
      // Online-only: no local cache, just mark initialized
      set({ initialized: true });
      return;
    }
    try {
      const res = await api.get('/users/me');
      const fresh = res.data?.data as User;
      if (fresh?.id) {
        applyAssignedVoice(fresh.assignedVoice);
        set({ user: fresh, initialized: true });
        return;
      }
    } catch (err: any) {
      if (err?.response?.status) {
        set({ user: null, initialized: true });
        return;
      }
    }
    // Network error — keep existing user if any
    set((state) => ({ initialized: true, user: state.user }));
  },

  refreshBalance: async () => {
    if (!navigator.onLine) return;
    try {
      const res = await api.get('/users/me');
      const fresh = res.data?.data as User;
      if (fresh?.id) {
        const serverBalance = Number(fresh.balance);
        set((state) => ({
          user: state.user ? { ...state.user, balance: serverBalance } : fresh,
        }));
      }
    } catch {}
  },

  adjustUserBalance: (delta: number) => {
    set((state) => {
      if (!state.user) return state;
      return { user: { ...state.user, balance: (Number(state.user.balance) || 0) + delta } };
    });
  },

  dismissSwReady: () => set({ swReady: false }),
  setNegativeBalance: (val: boolean) => set({ negativeBalance: val }),
  setLastPositiveBalance: (val: number) => set({ lastPositiveBalance: val }),
}));
