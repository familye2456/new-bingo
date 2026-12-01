/**
 * Online-first API wrapper.
 * Game number sequences are cached in IDB after game creation so that
 * callNumber reads locally (no server round-trip per call) and fires a
 * background POST to keep the server in sync.
 */
import { api } from './api';
import { useAuthStore } from '../store/authStore';
import { saveGameSequence, getGameSequence, advanceGameSequence, deleteGameSequence } from './db';

// ── Helpers ───────────────────────────────────────────────────────────────────

function toList(d: any): any[] {
  if (Array.isArray(d)) return d;
  if (Array.isArray(d?.data)) return d.data;
  if (Array.isArray(d?.data?.data)) return d.data.data;
  return [];
}

// ── Global sequence helpers (kept for WinDetector admin tool) ────────────────

export async function prefetchGlobalSequence(userId?: string): Promise<number[] | null> {
  try {
    const res = await api.get('/games/global-sequence', { params: userId ? { userId } : {} });
    const seq: number[] = res.data?.data?.sequence ?? res.data?.sequence;
    if (Array.isArray(seq) && seq.length === 75) return seq;
  } catch {}
  return null;
}

export async function getCachedGlobalSequence(_userId?: string): Promise<{ sequence: number[]; generatedAt: string } | null> {
  return null;
}

// ── User / auth ───────────────────────────────────────────────────────────────

export const offlineUserApi = {
  me: async () => {
    const res = await api.get('/users/me');
    return res.data?.data ?? res.data;
  },

  myCartelas: async () => {
    const res = await api.get('/cartelas/mine');
    return toList(res.data);
  },

  myTransactions: async () => {
    const res = await api.get('/users/me/transactions');
    return toList(res.data);
  },
};

// ── Games ─────────────────────────────────────────────────────────────────────

export const offlineGameApi = {
  list: async (status?: string): Promise<any[]> => {
    const res = await api.get('/games', { params: status ? { status } : undefined });
    return toList(res.data);
  },

  myGames: async (): Promise<any[]> => {
    const res = await api.get('/games');
    const result = toList(res.data);
    console.log('[myGames] total games returned:', result.length);
    console.log('[myGames] raw response:', JSON.stringify(res.data).slice(0, 300));
    return result;
  },

  myGamesToday: async (): Promise<any[]> => {
    const res = await api.get('/games', { params: { date: 'today' } });
    const result = toList(res.data);
    console.log('[myGamesToday] games returned:', result.length);
    console.log('[myGamesToday] raw response:', JSON.stringify(res.data).slice(0, 300));
    return result;
  },

  myGamesDebug: async (): Promise<void> => {
    // Also call /users/me to get the real user id
    const meRes = await api.get('/users/me');
    console.log('[DEBUG] /users/me response:', JSON.stringify(meRes.data).slice(0, 300));
    // Call /games/mine to see game_cartelas-based results
    const mineRes = await api.get('/games/mine', { params: { page: 1, limit: 10 } });
    console.log('[DEBUG] /games/mine response:', JSON.stringify(mineRes.data).slice(0, 500));
    // Call /games to see creatorId-based results
    const gamesRes = await api.get('/games');
    console.log('[DEBUG] /games response (creatorId filter):', JSON.stringify(gamesRes.data).slice(0, 500));
  },

  get: async (id: string): Promise<any> => {
    const res = await api.get(`/games/${id}`);
    return res.data?.data?.data ?? res.data?.data ?? res.data;
  },

  create: async (data: { cartelaIds: string[]; betAmountPerCartela: number; winPattern?: string; housePercentage?: number }) => {
    const res = await api.post('/games', data);
    const game = res.data?.data?.data ?? res.data?.data ?? res.data;
    // Cache the sequence in IDB so callNumber can read locally
    if (game?.id && Array.isArray(game.numberSequence) && game.numberSequence.length === 75) {
      const calledCount = (game.calledNumbers ?? []).length;
      await saveGameSequence(game.id, game.numberSequence, calledCount);
    }
    // Refresh balance after game creation
    useAuthStore.getState().refreshBalance();
    return { data: { data: game } };
  },

  getCartelas: async (gameId: string): Promise<any[]> => {
    const res = await api.get(`/games/${gameId}/cartelas`);
    return toList(res.data);
  },

  callNumber: async (gameId: string): Promise<any> => {
    // ── Local-first: read next number from IDB sequence ──────────────────────
    const cached = await getGameSequence(gameId);
    if (cached && cached.calledCount < 75) {
      const number = cached.sequence[cached.calledCount];
      const remaining = 75 - (cached.calledCount + 1);

      // Advance local counter immediately so the next call returns the right number
      await advanceGameSequence(gameId);

      // Fire-and-forget POST to keep server in sync — don't wait for it
      api.post(`/games/${gameId}/call`).catch(() => {});

      // Return in the same shape the server would
      return { data: { data: { number, remaining } } };
    }

    // ── Fallback: no local cache — go to server and cache the sequence ────────
    const res = await api.post(`/games/${gameId}/call`);
    const data = res.data?.data ?? res.data;

    // If server returned the game object (with numberSequence), cache it now
    if (data?.numberSequence?.length === 75) {
      const calledCount = (data.calledNumbers ?? []).length;
      await saveGameSequence(gameId, data.numberSequence, calledCount);
    }

    return res;
  },

  finish: async (gameId: string): Promise<any> => {
    const res = await api.post(`/games/${gameId}/finish`);
    // Clear cached sequence — game is over
    await deleteGameSequence(gameId);
    useAuthStore.getState().refreshBalance();
    return res;
  },

  reset: async (gameId: string): Promise<void> => {
    await api.post(`/games/${gameId}/reset`);
    // Clear cached sequence — game resets to zero, fetch fresh on next call
    await deleteGameSequence(gameId);
  },

  claimBingo: async (gameId: string, cartelaId: string): Promise<any> => {
    const res = await api.post(`/games/${gameId}/bingo`, { cartelaId });
    useAuthStore.getState().refreshBalance();
    return res;
  },

  markNumber: async (cartelaId: string, number: number): Promise<any> => {
    return api.post(`/games/cartelas/${cartelaId}/mark`, { number });
  },

  checkCartela: async (gameId: string, cardNumber: number, sessionCalledNumbers?: number[]): Promise<{
    registered: boolean;
    isWinner: boolean;
    winPattern: string | null;
    numbers?: number[];
    patternMask?: boolean[];
  }> => {
    try {
      const res = await api.get(`/games/${gameId}/check/${cardNumber}`);
      const serverData = res.data?.data ?? null;
      if (!serverData?.registered) {
        return { registered: false, cardNumber, isWinner: false, winPattern: null } as any;
      }

      // Recalculate patternMask from session called numbers
      if (Array.isArray(serverData.numbers) && sessionCalledNumbers !== undefined) {
        const mask: boolean[] = serverData.numbers.map((n: number, i: number) =>
          i === 12 ? true : sessionCalledNumbers.includes(n)
        );

        const user = useAuthStore.getState().user as any;
        const allowedPats: string[] | null = user?.allowedPatterns ?? null;
        const allows = (p: string) => !allowedPats || allowedPats.includes(p);

        const countL = (): number => {
          let n = 0;
          for (let r = 0; r < 5; r++) if ([0,1,2,3,4].every(c => mask[r*5+c])) n++;
          for (let c = 0; c < 5; c++) if ([0,1,2,3,4].every(r => mask[r*5+c])) n++;
          if ([0,6,12,18,24].every(i => mask[i])) n++;
          if ([4,8,12,16,20].every(i => mask[i])) n++;
          if (allows('fourCorners')    && mask[0] && mask[4] && mask[20] && mask[24]) n++;
          if (allows('roundFree')      && [6,7,8,11,13,16,17,18].every(i => mask[i])) n++;
          if (allows('centerDiamond')  && mask[6] && mask[8] && mask[16] && mask[18]) n++;
          if (allows('centerCross')    && mask[7] && mask[11] && mask[13] && mask[17]) n++;
          if (allows('topLeft2x2')     && mask[0] && mask[1] && mask[5] && mask[6]) n++;
          if (allows('topRight2x2')    && mask[3] && mask[4] && mask[8] && mask[9]) n++;
          if (allows('bottomLeft2x2')  && mask[15] && mask[16] && mask[20] && mask[21]) n++;
          if (allows('bottomRight2x2') && mask[18] && mask[19] && mask[23] && mask[24]) n++;
          return n;
        };

        const checkWinFromMask = (pattern: string): boolean => {
          switch (pattern) {
            case 'line1': case 'any': return countL() >= 1;
            case 'line2': return countL() >= 2;
            case 'line3': return countL() >= 3;
            case 'fullhouse': case 'blackout': return mask.every(Boolean);
            case 'fourCorners': return mask[0] && mask[4] && mask[20] && mask[24];
            case 'X': return [0,6,12,18,24].every(i=>mask[i]) && [4,8,12,16,20].every(i=>mask[i]);
            case 'plus': return [10,11,12,13,14].every(i=>mask[i]) && [2,7,12,17,22].every(i=>mask[i]);
            case 'T': return [0,1,2,3,4].every(i=>mask[i]) && [2,7,12,17,22].every(i=>mask[i]);
            case 'L': return [0,5,10,15,20].every(i=>mask[i]) && [20,21,22,23,24].every(i=>mask[i]);
            case 'frame': return [0,1,2,3,4,5,9,10,14,15,19,20,21,22,23,24].every(i=>mask[i]);
            case 'roundFree': return [6,7,8,11,13,16,17,18].every(i=>mask[i]);
            case 'centerDiamond': return mask[6] && mask[8] && mask[16] && mask[18];
            case 'centerCross': return mask[7] && mask[11] && mask[13] && mask[17];
            case 'topLeft2x2': return mask[0] && mask[1] && mask[5] && mask[6];
            case 'topRight2x2': return mask[3] && mask[4] && mask[8] && mask[9];
            case 'bottomLeft2x2': return mask[15] && mask[16] && mask[20] && mask[21];
            case 'bottomRight2x2': return mask[18] && mask[19] && mask[23] && mask[24];
            case 'row': return [0,1,2,3,4].some(r => [0,1,2,3,4].every(c => mask[r*5+c]));
            case 'column': return [0,1,2,3,4].some(c => [0,1,2,3,4].every(r => mask[r*5+c]));
            case 'diagonal': return [0,6,12,18,24].every(i=>mask[i]) || [4,8,12,16,20].every(i=>mask[i]);
            default: return countL() >= 1;
          }
        };

        const getAchievedPattern = (): string | null => {
          if (mask.every(Boolean)) return 'fullhouse';
          if (checkWinFromMask('frame')) return 'frame';
          if (checkWinFromMask('X')) return 'X';
          if (checkWinFromMask('plus')) return 'plus';
          if (checkWinFromMask('T')) return 'T';
          if (checkWinFromMask('L')) return 'L';
          if (checkWinFromMask('roundFree')) return 'roundFree';
          if (checkWinFromMask('centerDiamond')) return 'centerDiamond';
          if (checkWinFromMask('centerCross')) return 'centerCross';
          if (checkWinFromMask('fourCorners')) return 'fourCorners';
          if (checkWinFromMask('topLeft2x2')) return 'topLeft2x2';
          if (checkWinFromMask('topRight2x2')) return 'topRight2x2';
          if (checkWinFromMask('bottomLeft2x2')) return 'bottomLeft2x2';
          if (checkWinFromMask('bottomRight2x2')) return 'bottomRight2x2';
          const lines = countL();
          if (lines >= 3) return 'line3';
          if (lines >= 2) return 'line2';
          if (lines >= 1) return 'line1';
          return null;
        };

        // Zero-match win: 15+ numbers called and none appear on this cartela
        const calledSet = new Set(sessionCalledNumbers);
        const nonCenter = (serverData.numbers as number[]).filter((_: number, i: number) => i !== 12);
        const isZeroMatch = sessionCalledNumbers.length >= 15 && nonCenter.every((n: number) => !calledSet.has(n));

        // Get required win pattern from server data
        const requiredPattern: string = serverData.winPattern ?? 'line1';
        const isWinner = isZeroMatch || checkWinFromMask(requiredPattern);
        const achievedPattern = isZeroMatch ? 'zeroMatch' : getAchievedPattern();

        return { ...serverData, patternMask: mask, isWinner, winPattern: achievedPattern };
      }
      return serverData;
    } catch (err: any) {
      if (err?.response?.status) {
        return { registered: false, cardNumber, isWinner: false, winPattern: null } as any;
      }
      throw err;
    }
  },
};

// ── No-op stubs kept so imports in other files don't break ───────────────────

export function isOnline() { return navigator.onLine; }
export function isServerReachable() { return navigator.onLine; }
export function isFlushInProgress() { return false; }
export function setGameSessionActive(_active: boolean) {}
export function isGameSessionActive() { return false; }
export const _justFinishedIds = new Set<string>();
