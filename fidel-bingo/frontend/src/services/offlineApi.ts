/**
 * Offline-aware API — falls back to IndexedDB when the server is unreachable.
 * Offline fallback only applies to prepaid users.
 */
import { api } from './api';
import { dbGet, dbGetAll, dbPut, dbDelete, enqueue, adjustBalance } from './db';
import { useAuthStore, isNegativeBalanceLocked } from '../store/authStore';
import { _justFinishedIds, isFlushInProgress } from './sync';

/** Update both IndexedDB and Zustand store atomically */
async function applyBalanceDelta(delta: number) {
  await adjustBalance(delta);
  useAuthStore.getState().adjustUserBalance(delta);
}

// ── Per-game call mutex — prevents concurrent callNumber for the same game ───
const _callLocks = new Map<string, Promise<any>>();

function withCallLock<T>(gameId: string, fn: () => Promise<T>): Promise<T> {
  const prev = _callLocks.get(gameId) ?? Promise.resolve();
  const next = prev.then(fn, fn); // chain regardless of error
  _callLocks.set(gameId, next.catch(() => {})); // keep chain clean
  return next;
}

// ── Server reachability ───────────────────────────────────────────────────────

let _serverDown = false;
let _serverDownUntil = 0;
const SERVER_RETRY_COOLDOWN_MS = 15_000;

export function isOnline() {
  return navigator.onLine && (!_serverDown || Date.now() >= _serverDownUntil);
}

/** Expose server-down state so UI can show accurate connectivity status */
export function isServerReachable() {
  return navigator.onLine && (!_serverDown || Date.now() >= _serverDownUntil);
}

async function tryApi<T>(fn: () => Promise<T>): Promise<{ ok: true; data: T } | { ok: false }> {
  if (!navigator.onLine) {
    _serverDown = true;
    _serverDownUntil = Date.now() + SERVER_RETRY_COOLDOWN_MS;
    return { ok: false };
  }
  if (_serverDown && Date.now() < _serverDownUntil) return { ok: false };

  try {
    const data = await fn();
    _serverDown = false;
    _serverDownUntil = 0;
    return { ok: true, data };
  } catch (err: any) {
    const status = err?.response?.status;
    if (status >= 500 || status === 429) {
      _serverDown = true;
      _serverDownUntil = Date.now() + SERVER_RETRY_COOLDOWN_MS;
      return { ok: false };
    }
    // Preserve actionable client/auth errors (e.g. 401, 400).
    if (status) {
      _serverDown = false;
      throw err;
    }
    // No status = network error = server unreachable
    _serverDown = true;
    _serverDownUntil = Date.now() + SERVER_RETRY_COOLDOWN_MS;
    return { ok: false };
  }
}

async function isPrepaid(): Promise<boolean> {
  const user = await dbGet<{ paymentType?: string }>('user', 'me');
  if (!user) return false;
  // FIX: Only return true if paymentType is explicitly 'prepaid'. 
  // Defaulting to true when paymentType is missing was causing Postpaid users 
  // to be treated as Prepaid.
  return user.paymentType === 'prepaid';
}

/** Fisher-Yates shuffle of numbers 1–75 */
function shuffleSequence(): number[] {
  const arr = Array.from({ length: 75 }, (_, i) => i + 1);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Fetch the server's GlobalSequence for this user and store it in IDB.
 * Called before game creation so the offline fallback uses the same sequence
 * the server will assign to the next game. Also used by admin WinDetector to
 * predict which cartela wins before the game is created.
 *
 * Returns the sequence array, or null if unreachable (caller should fall back
 * to shuffleSequence()).
 */
export async function prefetchGlobalSequence(userId?: string): Promise<number[] | null> {
  try {
    const res = await api.get('/games/global-sequence', { params: userId ? { userId } : {} });
    const seq: number[] = res.data?.data?.sequence ?? res.data?.sequence;
    if (Array.isArray(seq) && seq.length === 75) {
      const key = userId ?? 'singleton';
      await dbPut('globalSequence', { sequence: seq, generatedAt: new Date().toISOString() }, key);
      return seq;
    }
  } catch { /* server unreachable — use cached */ }
  return null;
}

/** Read the most recently cached GlobalSequence for this user from IDB */
export async function getCachedGlobalSequence(userId?: string): Promise<{ sequence: number[]; generatedAt: string } | null> {
  const key = userId ?? 'singleton';
  const cached = await dbGet<{ sequence: number[]; generatedAt: string }>('globalSequence', key);
  if (cached?.sequence?.length === 75) return cached;
  return null;
}

/** Safely extract an array from any response shape */
function toList(data: any): any[] {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.data)) return data.data;
  if (data && Array.isArray(data.data?.data)) return data.data.data;
  return [];
}

// ── Auth ─────────────────────────────────────────────────────────────────────

export const offlineAuthApi = {
  me: async () => {
    try {
      const result = await tryApi(() => api.get('/users/me'));
      if (result.ok) {
        await dbPut('user', result.data.data, 'me'); // result.data = { success, data: user }
        return result.data;
      }
    } catch {
      // server up but auth failed — fall through to cache
    }
    const cached = await dbGet<any>('user', 'me');
    if (cached) return { data: cached };
    throw new Error('Not authenticated');
  },
};

// ── User ─────────────────────────────────────────────────────────────────────

export const offlineUserApi = {
  updateMe: (data: object) => api.patch('/users/me', data),

  myCartelas: async (): Promise<any[]> => {
    // Always scope to the current user — never return another user's cached cartelas
    const currentUser = await dbGet<any>('user', 'me');
    const currentUserId: string | undefined = currentUser?.id;

    const allCached = await dbGetAll<any>('cartelas');
    // Only return cartelas explicitly tagged to the current user
    const cached = currentUserId
      ? allCached.filter((c: any) => c.userId === currentUserId)
      : [];

    // Online + cache populated → return cache immediately, refresh in background
    if (navigator.onLine && cached.length > 0) {
      tryApi(() => api.get('/cartelas/mine')).then((result) => {
        if (result.ok) {
          const list = toList(result.data);
          // Tag each cartela with the current userId before storing
          const tagged = list.map((c: any) => ({ ...c, userId: currentUserId }));
          Promise.all(tagged.filter((c: any) => c.id).map((c: any) => dbPut('cartelas', c)));
        }
      });
      return cached;
    }

    // Online + cache empty → blocking fetch to populate IDB
    if (navigator.onLine) {
      const result = await tryApi(() => api.get('/cartelas/mine'));
      if (result.ok) {
        const list = toList(result.data);
        const tagged = list.map((c: any) => ({ ...c, userId: currentUserId }));
        await Promise.all(tagged.filter((c: any) => c.id).map((c: any) => dbPut('cartelas', c)));
        return tagged;
      }
    }

    return cached;
  },

  myTransactions: async (): Promise<any[]> => {
    if (navigator.onLine) {
      try {
        const res = await api.get('/users/me/transactions');
        const serverList = toList(res.data);
        await Promise.all(serverList.map((t: any) => dbPut('transactions', t)));
        // Merge offline transactions not yet synced
        const allLocal = await dbGetAll<any>('transactions');
        const offlineTx = allLocal.filter((t: any) =>
          String(t.id).startsWith('tx-bet-offline-') || String(t.id).startsWith('tx-win-offline-')
        );
        return [...serverList, ...offlineTx];
      } catch (err: any) {
        if (err?.response?.status) throw err;
      }
    }
    // Both prepaid and postpaid fall back to cache when offline
    return dbGetAll<any>('transactions');
  },
};

// ── Games ─────────────────────────────────────────────────────────────────────

export const offlineGameApi = {
  list: async (_status?: string): Promise<any[]> => {
    const result = await tryApi(() =>
      api.get('/games', { params: _status ? { status: _status } : undefined })
    );
    if (result.ok) {
      const list = toList(result.data);
      // Remove stale cached games that no longer belong to this user
      const allLocal = await dbGetAll<any>('games');
      const serverIds = new Set(list.map((g: any) => g.id));
      await Promise.all(
        allLocal
          .filter((g: any) => !String(g.id).startsWith('offline-') && !serverIds.has(g.id))
          .map((g: any) => dbDelete('games', g.id))
      );
      // Only cache games belonging to the current user to avoid cross-user data leaks
      const currentUser = await dbGet<any>('user', 'me');
      const isPrepaidUser = !currentUser || currentUser.paymentType !== 'postpaid';
      const ownGames = currentUser
        ? list
          .filter((g: any) => g.creatorId === currentUser.id)
          .map((g: any) => {
            const localGame = allLocal.find((local: any) => String(local.id) === String(g.id));
            return {
              ...g,
              ...(isPrepaidUser && localGame?.numberSequence
                ? { numberSequence: localGame.numberSequence }
                : {}),
              ...(isPrepaidUser && localGame?.calledNumbers
                ? { calledNumbers: localGame.calledNumbers }
                : {}),
            };
          })
        : [];
      await Promise.all(ownGames.filter((g: any) => g.id).map((g: any) => dbPut('games', g)));
      // Also include offline games with matching status
      const offlineGames = allLocal.filter((g: any) =>
        String(g.id).startsWith('offline-') &&
        (!_status || g.status === _status)
      );
      const uniqueOffline = offlineGames.filter((g: any) => !serverIds.has(g.id));
      return [...list, ...uniqueOffline];
    }
    // Offline fallback — all users get cached data
    const all = await dbGetAll<any>('games');
    return _status ? all.filter((g: any) => g.status === _status) : all;
  },

  myGames: async (): Promise<any[]> => {
    const result = await tryApi(() => api.get('/games/mine'));
    if (result.ok) {
      try {
        const serverList = toList(result.data.data);

        // Preserve locally-finished status in case server hasn't caught up yet
        const allLocal = await dbGetAll<any>('games');
        const localFinishedIds = new Set([
          ...allLocal.filter((g: any) => g.status === 'finished').map((g: any) => String(g.id)),
          ..._justFinishedIds,
        ]);

        // Only write games the current user created into IDB — never other users' games
        const currentUser = await dbGet<any>('user', 'me');
        const mergedList = serverList.map((g: any) => {
          const local = allLocal.find((l: any) => String(l.id) === String(g.id));
          const base = {
            ...g,
            cartelaIds: g.cartelaIds ?? local?.cartelaIds,
          };
          return localFinishedIds.has(String(g.id)) && g.status !== 'finished'
            ? { ...base, status: 'finished' }
            : base;
        });

        // Only cache games belonging to the current user
        const ownGames = mergedList.filter((g: any) => g.creatorId === currentUser?.id && g.id);
        for (const g of ownGames) await dbPut('games', g);

        // Merge still-pending offline games, deduplicate by id
        const offlineGames = allLocal.filter((g: any) => String(g.id).startsWith('offline-'));
        const serverIds = new Set(serverList.map((g: any) => g.id));
        const uniqueOffline = offlineGames.filter((g: any) => !serverIds.has(g.id));
        console.log(`[myGames] server=${serverList.length} offline=${uniqueOffline.length} total=${mergedList.length + uniqueOffline.length}`);
        return [...mergedList, ...uniqueOffline];
      } catch { /* Use the local cache if merging the response fails. */ }
    }
    // All users fall back to IDB cache when server is unreachable
    const user = await dbGet<any>('user', 'me');
    const all = await dbGetAll<any>('games');
    const seen = new Set<string>();
    const deduped = all.filter((g: any) => {
      if (seen.has(g.id)) return false;
      seen.add(g.id);
      return true;
    });
    return user ? deduped.filter((g: any) => g.creatorId === user.id) : deduped;
  },

  get: async (id: string): Promise<any> => {
    const result = await tryApi(() => api.get(`/games/${id}`));
    if (result.ok) return result.data.data.data;
    // All users fall back to cache when server is unreachable
    return dbGet('games', id);
  },

  /**
   * Create a game.
   * Prepaid → ALWAYS offline-first (instant), sync in background
   * Postpaid → POST to server, cache result in background
   */
  create: async (data: { cartelaIds: string[]; betAmountPerCartela: number; winPattern?: string; housePercentage?: number }) => {
    const HOUSE_PCT = data.housePercentage ?? 10;

    // Hard block — check both Zustand store AND persisted localStorage flag
    // (localStorage survives page reloads; Zustand resets to false on reload without it)
    if (useAuthStore.getState().negativeBalance || isNegativeBalanceLocked()) {
      throw Object.assign(new Error('Account locked: negative balance'), { code: 'NEGATIVE_BALANCE' });
    }

    const user = await dbGet<any>('user', 'me');
    const isPrepaidUser = !user || user.paymentType !== 'postpaid';

    // Postpaid users → use server (real-time billing required)
    if (!isPrepaidUser) {
      const result = await tryApi(() => api.post('/games', data));
      if (result.ok) {
        const game = result.data.data.data ?? result.data.data ?? result.data;
        // Cache in background — don't block navigation
        Promise.resolve().then(async () => {
          await dbPut('games', { ...game, cartelaIds: data.cartelaIds });
          await dbPut('gameCartelas', data.cartelaIds, game.id);
          await _writeBetTransactions(game.id, data.cartelaIds, data.betAmountPerCartela, Number(game.housePercentage ?? HOUSE_PCT));
          // Skip balance refresh during sync flush — refreshCache() will set the
          // correct server balance after all queued games are billed.
          if (!isFlushInProgress()) useAuthStore.getState().refreshBalance();
        }).catch(() => {});
        return result.data;
      }
      // Server failed for postpaid → throw error (postpaid requires server)
      throw Object.assign(new Error('Server unreachable'), { code: 'SERVER_UNREACHABLE' });
    }

    // Prepaid users → try server first when online; fall back to offline if unreachable
    const totalBet = data.betAmountPerCartela * data.cartelaIds.length;
    const houseCut = Math.ceil(totalBet * (HOUSE_PCT / 100));

    // Block prepaid users from creating games when balance is insufficient
    if (useAuthStore.getState().negativeBalance || isNegativeBalanceLocked()) {
      throw Object.assign(new Error('Account locked: negative balance'), { code: 'NEGATIVE_BALANCE' });
    }
    const currentBalance = Number(user?.balance ?? 0);
    if (currentBalance <= 0 || currentBalance < houseCut) {
      throw Object.assign(new Error('Insufficient balance'), { code: 'INSUFFICIENT_BALANCE' });
    }

    // When online, create directly on server (no temp ID, real game immediately)
    if (isOnline()) {
      // Pre-fetch GlobalSequence before creating — stores it in IDB so:
      // 1. Offline fallback uses the exact same sequence the server will assign
      // 2. Admin WinDetector can predict winner using this sequence before game creation
      await prefetchGlobalSequence(user?.id);

      const result = await tryApi(() => api.post('/games', data));
      if (result.ok) {
        const game = result.data.data.data ?? result.data.data ?? result.data;
        // Cache in background so offline fallback works for this game
        Promise.resolve().then(async () => {
          await dbPut('games', { ...game, cartelaIds: data.cartelaIds });
          await dbPut('gameCartelas', data.cartelaIds, game.id);
          await _writeBetTransactions(game.id, data.cartelaIds, data.betAmountPerCartela, Number(game.housePercentage ?? HOUSE_PCT));
          // After game creation the server regenerates GlobalSequence for next game —
          // immediately fetch and cache the NEW sequence so WinDetector is always current.
          prefetchGlobalSequence(user?.id).catch(() => {});
          // Skip balance refresh during sync flush — refreshCache() will set the
          // correct server balance after all queued games are billed.
          if (!isFlushInProgress()) useAuthStore.getState().refreshBalance();
        }).catch(() => {});
        return result.data;
      }
      // Server call failed — fall through to offline creation below
    }

    // Offline fallback: create locally in IndexedDB and queue for sync
    const now = new Date().toISOString();
    const prizePool = totalBet - houseCut;
    const tempId = `offline-${Date.now()}`;

    // Use the server's pre-fetched GlobalSequence if available — this ensures the
    // offline game uses the exact same number order the server will assign when synced.
    // Fall back to a local shuffle only if no cached sequence exists.
    const cachedSeq = await getCachedGlobalSequence(user?.id);
    const numberSequence = cachedSeq?.sequence ?? shuffleSequence();

    const game = {
      id: tempId, status: 'active', betAmount: data.betAmountPerCartela,
      cartelaCount: data.cartelaIds.length, totalBets: totalBet, prizePool, houseCut,
      housePercentage: HOUSE_PCT, calledNumbers: [], numberSequence,
      winnerIds: [], isWinner: false, winPattern: data.winPattern ?? 'any',
      creatorId: user?.id ?? '', createdAt: now, cartelaIds: data.cartelaIds,
    };

    await dbPut('games', game);
    await dbPut('gameCartelas', data.cartelaIds, tempId);
    await _writeBetTransactions(tempId, data.cartelaIds, data.betAmountPerCartela, HOUSE_PCT);
    await applyBalanceDelta(-houseCut);

    // After deducting, check if balance went negative — lock immediately if so
    const updatedUser = await dbGet<any>('user', 'me');
    const newBalance = Number(updatedUser?.balance ?? 0);
    if (newBalance < 0) {
      localStorage.setItem('neg_balance_locked', '1');
      useAuthStore.setState({ negativeBalance: true });
      // Alert backend in background
      if (navigator.onLine) api.post('/users/me/alert-negative-balance').catch(() => {});
    }

    // Queue for background sync when online
    await enqueue({ 
      type: 'createGame', 
      payload: { 
        tempId, 
        ...data,
        createdAt: now, // Preserve original offline timestamp for server sync
      } 
    });
    return { data: { data: game } };
  },

  reset: async (gameId: string) => {
    if (!String(gameId).startsWith('offline-')) {
      const result = await tryApi(() => api.post(`/games/${gameId}/reset`));
      if (result.ok) {
        const cached = await dbGet<any>('games', gameId);
        if (cached) { cached.calledNumbers = []; await dbPut('games', cached, gameId); }
        return result.data;
      }
    }
    const game = await dbGet<any>('games', gameId);
    if (game) { game.calledNumbers = []; await dbPut('games', game, gameId); }
    return { data: { success: true } };
  },

  callNumber: async (gameId: string) => {
    return withCallLock(gameId, async () => {
      console.log('[offlineApi.callNumber] Starting for gameId:', gameId);

      // All users use local IDB sequence — no server call for number calling.
      // Server is only used for game creation/billing, not for the number sequence.
      const game = await dbGet<any>('games', gameId);
      if (!game) {
        console.log('[offlineApi.callNumber] Game not found in IDB');
        return { data: { data: { number: null, remaining: 0 } } };
      }

      const called: number[] = game.calledNumbers ?? [];
      const nextIndex = called.length;
      console.log('[offlineApi.callNumber] Called numbers:', called.length, 'Next index:', nextIndex);

      if (nextIndex >= 75) {
        console.log('[offlineApi.callNumber] All numbers called');
        return { data: { data: { number: null, remaining: 0 } } };
      }

      if (!game.numberSequence || game.numberSequence.length !== 75) {
        // For postpaid users, fetch the sequence from the server rather than generating locally
        const user = await dbGet<any>('user', 'me');
        const isPostpaid = user?.paymentType === 'postpaid';
        if (isPostpaid && !String(gameId).startsWith('offline-')) {
          console.log('[offlineApi.callNumber] Fetching sequence from server for postpaid user');
          try {
            const res = await api.get(`/games/${gameId}`);
            const serverGame = res.data?.data ?? res.data;
            if (serverGame?.numberSequence?.length === 75) {
              game.numberSequence = serverGame.numberSequence;
              game.calledNumbers = serverGame.calledNumbers ?? game.calledNumbers;
              await dbPut('games', game, gameId);
            } else {
              game.numberSequence = shuffleSequence();
            }
          } catch {
            game.numberSequence = shuffleSequence();
          }
        } else {
          console.log('[offlineApi.callNumber] Generating new sequence');
          game.numberSequence = shuffleSequence();
        }
      }

      const number = game.numberSequence[nextIndex];
      game.calledNumbers = [...called, number];

      console.log('[offlineApi.callNumber] Saving to IDB - number:', number);
      await dbPut('games', game, gameId);
      console.log('[offlineApi.callNumber] Saved to IDB successfully');

      return { data: { data: { number, remaining: 75 - game.calledNumbers.length } } };
    }); // end withCallLock
  },

  /**
   * Finish a game.
   * Online  → POST to server, update cached game status.
   * Offline → mark finished locally, enqueue for sync.
   * Returns { data: { data: { game, bonusCardNumber, bonusAmount } } } when online.
   */
  finish: async (gameId: string) => {
    // If online and not an offline-id game, call server to get bonus result
    if (!String(gameId).startsWith('offline-')) {
      const result = await tryApi(() => api.post(`/games/${gameId}/finish`));
      if (result.ok) {
        const game = await dbGet<any>('games', gameId);
        if (game) { game.status = 'finished'; await dbPut('games', game, gameId); }
        return result.data;
      }
    }

    // Server unreachable — mark locally and enqueue for all users
    const game = await dbGet<any>('games', gameId);
    if (game) {
      game.status = 'finished';
      await dbPut('games', game, gameId);
    }
    await enqueue({ type: 'finishGame', payload: { gameId } });
    return { data: { data: null } };
  },

  /**
   * Claim bingo.
   * Online  → POST to server, add prize to local balance from server response.
   * Offline → mark winner locally, write win transaction, add prizePool to balance, enqueue.
   */
  claimBingo: async (gameId: string, cartelaId: string) => {
    const result = await tryApi(() => api.post(`/games/${gameId}/bingo`, { cartelaId }));
    if (result.ok) {
      // { success, data: { valid, amount } }
      const amount = Number(result.data.data?.data?.amount ?? 0);
      if (amount > 0) await applyBalanceDelta(amount);
      return result.data;
    }

    // Server unreachable — handle locally for all users
    const [game, user] = await Promise.all([
      dbGet<any>('games', gameId),
      dbGet<any>('user', 'me'),
    ]);

    if (game) {
      game.isWinner = true;
      game.winnerIds = [...(game.winnerIds ?? []), user?.id].filter(Boolean);
      await dbPut('games', game, gameId);

      // prizePool is already correctly calculated (totalBets - houseCut)
      // Round down to nearest 10 (e.g. 253 → 250)
      const prize = Math.floor(Number(game.prizePool ?? 0) / 10) * 10;
      if (prize > 0) {
        await dbPut('transactions', {
          id: `tx-win-${gameId}-${cartelaId}`,
          transactionType: 'win',
          amount: prize,
          status: 'completed',
          description: `Won game ${gameId.slice(0, 8)}`,
          createdAt: new Date().toISOString(),
          userId: user?.id,
        });
        // Balance credit deferred — will be applied when server confirms during sync
      }
    }

    await enqueue({ type: 'claimBingo', payload: { gameId, cartelaId } });
    return { data: { data: null } };
  },

  markNumber: async (cartelaId: string, number: number) => {
    const result = await tryApi(() => api.post(`/games/cartelas/${cartelaId}/mark`, { number }));
    if (result.ok) return result.data;
    // Enqueue for all users when offline
    await enqueue({ type: 'markNumber', payload: { cartelaId, number } });
    return { data: { data: null } };
  },

  getCartelas: async (gameId: string) => {
    // Prepaid users always fetch from IDB (even when online)
    // Offline games (when system is offline) also use IDB
    const prepaid = await isPrepaid();
    const isOfflineGame = String(gameId).startsWith('offline-');
    
    if (prepaid || isOfflineGame) {
      const cartelaIds = await dbGet<string[]>('gameCartelas', gameId);
      if (cartelaIds && cartelaIds.length > 0) {
        const cartelas = await Promise.all(
          cartelaIds.map(id => dbGet('cartelas', id))
        );
        return { data: { data: cartelas.filter(Boolean) } };
      }

      // IDB empty and it's a real server game (not offline-) — fetch from server to populate cache
      if (!isOfflineGame && navigator.onLine) {
        const result = await tryApi(() => api.get(`/games/${gameId}/cartelas`));
        if (result.ok) {
          const list = toList(result.data);
          const ids: string[] = [];
          const currentUser = await dbGet<any>('user', 'me');
          for (const c of list) {
            if (c.id) {
              await dbPut('cartelas', { ...c, userId: currentUser?.id });
              ids.push(c.id);
            }
          }
          if (ids.length > 0) await dbPut('gameCartelas', ids, gameId);
          const cachedGame = await dbGet<any>('games', gameId);
          if (cachedGame) { cachedGame.cartelaIds = ids; await dbPut('games', cachedGame); }
          return result.data;
        }
      }
      return { data: { data: [] } };
    }

    // Postpaid users with online games - fetch from server
    const result = await tryApi(() => api.get(`/games/${gameId}/cartelas`));
    if (result.ok) {
      const list = toList(result.data);
      const ids: string[] = [];
      for (const c of list) {
        if (c.id) { await dbPut('cartelas', c); ids.push(c.id); }
      }
      // Persist gameId → cartelaIds mapping in its own store (survives server cache overwrites)
      if (ids.length > 0) await dbPut('gameCartelas', ids, gameId);
      // Also patch the cached game record for backward compat
      const cachedGame = await dbGet<any>('games', gameId);
      if (cachedGame) {
        cachedGame.cartelaIds = ids;
        await dbPut('games', cachedGame);
      }
      return result.data;
    }
    return { data: { data: [] } };
  },

  checkCartela: async (gameId: string, cardNumber: number, sessionCalledNumbers?: number[]) => {
    // If it's an offline game, always use local check — server doesn't know about it yet
    if (!String(gameId).startsWith('offline-')) {
      // Always attempt the server even if _serverDown cooldown is active —
      // a stale cooldown from a different endpoint must not block win detection
      let serverData: any = null;
      try {
        const res = await api.get(`/games/${gameId}/check/${cardNumber}`);
        serverData = res.data?.data ?? null;
        // Success — clear server-down state so future calls aren't blocked
        // (imported inline to avoid circular; set via tryApi internals would require refactor)
      } catch (err: any) {
        // Only fall through to offline if it's a genuine network failure
        // (no response = offline). HTTP errors like 404/403 are real answers.
        if (err?.response?.status) {
          // Server responded with an error code — return it as not-registered
          return { registered: false, cardNumber, isWinner: false, winPattern: null };
        }
        // Network error → fall through to offline path below
        serverData = null;
      }

      if (serverData) {
        if (!serverData.registered) {
          return { registered: false, cardNumber, isWinner: false, winPattern: null };
        }

        // Cache this cartela and the gameCartelas mapping in IDB so offline fallback works
        // Also read currentUser here so allowedPatterns is available for win detection below
        const currentUser = await dbGet<any>('user', 'me');
        if (Array.isArray(serverData.numbers)) {
          const cartelaToCache = { ...serverData, id: serverData.id, cardNumber, userId: currentUser?.id };
          if (serverData.id) {
            await dbPut('cartelas', cartelaToCache).catch(() => {});
            // Ensure gameCartelas has this cartela ID for offline fallback
            const existingIds = await dbGet<string[]>('gameCartelas', gameId) ?? [];
            if (!existingIds.map(String).includes(String(serverData.id))) {
              await dbPut('gameCartelas', [...existingIds, String(serverData.id)], gameId).catch(() => {});
            }
          }
        }

        // Recalculate patternMask from session called numbers so the cartela preview
        // matches what the board shows (avoids stale mask from server's game.calledNumbers)
        if (Array.isArray(serverData.numbers) && sessionCalledNumbers !== undefined) {
          const mask: boolean[] = serverData.numbers.map((n: number, i: number) =>
            i === 12 ? true : sessionCalledNumbers.includes(n)
          );

          // Get the game's REQUIRED win pattern from IDB cache
          const cachedGame = await dbGet<any>('games', gameId);
          const requiredPattern: string = cachedGame?.winPattern ?? 'line1';

          // Read per-user allowed patterns so excluded specials don't count as lines
          const allowedPats: string[] | null = currentUser?.allowedPatterns ?? null;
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

          // Zero-match win: 15+ numbers called and none appear on this cartela (free center excluded)
          const calledSetL = new Set(serverData.calledNumbers ?? sessionCalledNumbers ?? []);
          const nonCenterL = (serverData.numbers as number[]).filter((_: number, i: number) => i !== 12);
          const isZeroMatchL = (serverData.calledNumbers?.length ?? sessionCalledNumbers?.length ?? 0) >= 15 && nonCenterL.every((n: number) => !calledSetL.has(n));

          const isWinner = isZeroMatchL || checkWinFromMask(requiredPattern);
          const achievedPattern = isZeroMatchL ? 'zeroMatch' : getAchievedPattern();
          return { ...serverData, patternMask: mask, isWinner, winPattern: achievedPattern };
        }
        return serverData;
      }
      // serverData is null → network error → fall through to offline path
    }

    // ── Offline fallback ──────────────────────────────────────────────────────
    const game = await dbGet<any>('games', gameId);
    if (!game) return { registered: false, cardNumber, isWinner: false, winPattern: null };

    // Get current user to scope cartela search — prevents cross-user false negatives
    const currentUser = await dbGet<any>('user', 'me');
    const currentUserId: string | undefined = currentUser?.id;

    // Find cartela by cardNumber in IDB — scoped to current user first, fallback to any
    const allCartelas = await dbGetAll<any>('cartelas');
    // Use Number() comparison on both sides to handle string/number type mismatch from IDB
    const cartela = allCartelas.find((c: any) =>
      Number(c.cardNumber) === Number(cardNumber) &&
      (!currentUserId || c.userId === currentUserId)
    ) ?? allCartelas.find((c: any) => Number(c.cardNumber) === Number(cardNumber));
    if (!cartela) return { registered: false, cardNumber, isWinner: false, winPattern: null };

    // Check membership: use dedicated gameCartelas store first (most reliable),
    // then fall back to game.cartelaIds (set on offline games and patched on online games)
    const storedIds = await dbGet<string[]>('gameCartelas', gameId);
    const cartelaIdList: string[] = storedIds
      ?? (Array.isArray(game.cartelaIds) ? game.cartelaIds : []);

    // String-normalize both sides to handle any UUID type inconsistency
    const inGame = cartelaIdList.map(String).includes(String(cartela.id));
    if (!inGame) return { registered: false, cardNumber, isWinner: false, winPattern: null };

    const called: number[] = sessionCalledNumbers ?? game.calledNumbers ?? [];
    const mask: boolean[] = (cartela.numbers as number[]).map((n, i) =>
      i === 12 ? true : called.includes(n)
    );

    // Replicate WinnerDetection — a "line" is any row, column, diagonal, and
    // special patterns (fourCorners, roundFree, centerDiamond, centerCross) only
    // when they are in the user's allowedPatterns (null = all allowed).
    const offlineAllowedPats: string[] | null = currentUser?.allowedPatterns ?? null;
    const offlineAllows = (p: string) => !offlineAllowedPats || offlineAllowedPats.includes(p);

    const countLines = (): number => {
      let n = 0;
      for (let r = 0; r < 5; r++) if ([0,1,2,3,4].every(c => mask[r*5+c])) n++;
      for (let c = 0; c < 5; c++) if ([0,1,2,3,4].every(r => mask[r*5+c])) n++;
      if ([0,6,12,18,24].every(i => mask[i])) n++;
      if ([4,8,12,16,20].every(i => mask[i])) n++;
      if (offlineAllows('fourCorners')    && mask[0] && mask[4] && mask[20] && mask[24]) n++;
      // Round Free ring (8 cells surrounding center) counts as a line — matches backend
      if (offlineAllows('roundFree')      && [6,7,8,11,13,16,17,18].every(i => mask[i])) n++;
      // Center Diamond — 4 diagonal neighbors of center
      if (offlineAllows('centerDiamond')  && mask[6] && mask[8] && mask[16] && mask[18]) n++;
      // Center Cross — 4 orthogonal neighbors of center
      if (offlineAllows('centerCross')    && mask[7] && mask[11] && mask[13] && mask[17]) n++;
      // 2×2 corner blocks
      if (offlineAllows('topLeft2x2')     && mask[0] && mask[1] && mask[5] && mask[6]) n++;
      if (offlineAllows('topRight2x2')    && mask[3] && mask[4] && mask[8] && mask[9]) n++;
      if (offlineAllows('bottomLeft2x2')  && mask[15] && mask[16] && mask[20] && mask[21]) n++;
      if (offlineAllows('bottomRight2x2') && mask[18] && mask[19] && mask[23] && mask[24]) n++;
      return n;
    };

    const checkWin = (pattern: string): boolean => {
      switch (pattern) {
        case 'line1': return countLines() >= 1;
        case 'line2': return countLines() >= 2;
        case 'line3': return countLines() >= 3;
        case 'fullhouse':
        case 'blackout': return mask.every(Boolean);
        case 'fourCorners': return mask[0] && mask[4] && mask[20] && mask[24];
        case 'X':            return [0,6,12,18,24].every(i => mask[i]) && [4,8,12,16,20].every(i => mask[i]);
        case 'plus':         return [10,11,12,13,14].every(i => mask[i]) && [2,7,12,17,22].every(i => mask[i]);
        case 'T':            return [0,1,2,3,4].every(i => mask[i]) && [2,7,12,17,22].every(i => mask[i]);
        case 'L':            return [0,5,10,15,20].every(i => mask[i]) && [20,21,22,23,24].every(i => mask[i]);
        case 'frame':        return [0,1,2,3,4,5,9,10,14,15,19,20,21,22,23,24].every(i => mask[i]);
        case 'roundFree':    return [6,7,8,11,13,16,17,18].every(i => mask[i]);
        case 'centerDiamond': return mask[6] && mask[8] && mask[16] && mask[18];
        case 'centerCross':   return mask[7] && mask[11] && mask[13] && mask[17];
        case 'topLeft2x2':     return mask[0] && mask[1] && mask[5] && mask[6];
        case 'topRight2x2':    return mask[3] && mask[4] && mask[8] && mask[9];
        case 'bottomLeft2x2':  return mask[15] && mask[16] && mask[20] && mask[21];
        case 'bottomRight2x2': return mask[18] && mask[19] && mask[23] && mask[24];
        // Legacy aliases — match backend behaviour
        case 'any':      return countLines() >= 1;
        case 'row':      return [0,1,2,3,4].some(r => [0,1,2,3,4].every(c => mask[r*5+c]));
        case 'column':   return [0,1,2,3,4].some(c => [0,1,2,3,4].every(r => mask[r*5+c]));
        case 'diagonal': return [0,6,12,18,24].every(i => mask[i]) || [4,8,12,16,20].every(i => mask[i]);
        default: return countLines() >= 1;
      }
    };

    const getWinPattern = (): string | null => {
      if (mask.every(Boolean)) return 'fullhouse';
      if (checkWin('frame')) return 'frame';
      if (checkWin('X')) return 'X';
      if (checkWin('plus')) return 'plus';
      if (checkWin('T')) return 'T';
      if (checkWin('L')) return 'L';
      if (checkWin('roundFree')) return 'roundFree';
      if (checkWin('centerDiamond')) return 'centerDiamond';
      if (checkWin('centerCross')) return 'centerCross';
      if (checkWin('fourCorners')) return 'fourCorners';
      if (checkWin('topLeft2x2')) return 'topLeft2x2';
      if (checkWin('topRight2x2')) return 'topRight2x2';
      if (checkWin('bottomLeft2x2')) return 'bottomLeft2x2';
      if (checkWin('bottomRight2x2')) return 'bottomRight2x2';
      const lines = countLines();
      if (lines === 0) return null;
      if (lines >= 3) return 'line3';
      if (lines >= 2) return 'line2';
      return 'line1';
    };

    const winPattern = getWinPattern();

    // Zero-match win: 15+ numbers called and none appear on this cartela (free center excluded)
    const calledSet = new Set(called);
    const nonCenter = (cartela.numbers as number[]).filter((_: number, i: number) => i !== 12);
    const isZeroMatch = called.length >= 15 && nonCenter.every((n: number) => !calledSet.has(n));

    const isWinner = isZeroMatch || checkWin(game.winPattern ?? 'line1');
    const finalPattern = isZeroMatch ? 'zeroMatch' : winPattern;

    return { registered: true, cardNumber, numbers: cartela.numbers, patternMask: mask, isWinner, winPattern: finalPattern };
  },
};

// ── Helpers ───────────────────────────────────────────────────────────────────

async function _writeBetTransactions(gameId: string, cartelaIds: string[], betPerCartela: number, housePct: number) {
  const user = await dbGet<any>('user', 'me');
  const totalBet = betPerCartela * cartelaIds.length;
  const houseCut = Math.ceil(totalBet * (housePct / 100));
  await dbPut('transactions', {
    id: `tx-bet-${gameId}`,
    transactionType: 'bet',
    amount: houseCut,
    status: 'completed',
    description: `House fee for game ${gameId.slice(0, 8)}`,
    createdAt: new Date().toISOString(),
    userId: user?.id,
  });
}
