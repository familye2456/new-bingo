/**
 * Audio helpers and sound caching.
 * A lightweight IDB store (`gameSequences`) is used to cache the number sequence
 * per game so callNumber reads locally instead of hitting the server each time.
 */
import { openDB, IDBPDatabase } from 'idb';

// ── Lightweight IDB for game sequence cache ───────────────────────────────────

const SEQ_DB_NAME  = 'fidel-seq';
const SEQ_DB_VER   = 1;

let _seqDb: IDBPDatabase | null = null;

async function getSeqDB(): Promise<IDBPDatabase> {
  if (_seqDb) return _seqDb;
  _seqDb = await openDB(SEQ_DB_NAME, SEQ_DB_VER, {
    upgrade(db) {
      // gameSequences: { gameId, sequence: number[], calledCount: number }
      if (!db.objectStoreNames.contains('gameSequences')) {
        db.createObjectStore('gameSequences', { keyPath: 'gameId' });
      }
    },
  });
  return _seqDb;
}

/** Persist a game's full 75-number sequence to IDB. */
export async function saveGameSequence(gameId: string, sequence: number[], calledCount = 0): Promise<void> {
  try {
    const db = await getSeqDB();
    await db.put('gameSequences', { gameId, sequence, calledCount });
  } catch { /* non-critical — server is fallback */ }
}

/** Read the cached sequence for a game. Returns null if not cached. */
export async function getGameSequence(gameId: string): Promise<{ sequence: number[]; calledCount: number } | null> {
  try {
    const db = await getSeqDB();
    const row = await db.get('gameSequences', gameId);
    if (row && Array.isArray(row.sequence) && row.sequence.length === 75) return row;
  } catch {}
  return null;
}

/** Advance the local calledCount (after a successful server call). */
export async function advanceGameSequence(gameId: string): Promise<void> {
  try {
    const db = await getSeqDB();
    const row = await db.get('gameSequences', gameId);
    if (row) {
      row.calledCount = (row.calledCount ?? 0) + 1;
      await db.put('gameSequences', row);
    }
  } catch {}
}

/** Delete a game's cached sequence (on finish/reset). */
export async function deleteGameSequence(gameId: string): Promise<void> {
  try {
    const db = await getSeqDB();
    await db.delete('gameSequences', gameId);
  } catch {}
}

// ── No-op stubs (kept so other files compile without changes) ─────────────────

// ── No-op stubs (kept so other files compile without changes) ─────────────────

export async function dbGet<T>(_store: string, _key: IDBValidKey): Promise<T | undefined> {
  return undefined;
}
export async function dbPut(_store: string, _value: unknown, _key?: IDBValidKey): Promise<void> {}
export async function dbPutMany(_store: string, _values: unknown[]): Promise<void> {}
export async function dbGetAll<T>(_store: string): Promise<T[]> { return []; }
export async function dbDelete(_store: string, _key: IDBValidKey): Promise<void> {}
export async function dbClear(_store: string): Promise<void> {}
export async function adjustBalance(_delta: number): Promise<void> {}
export async function enqueue(_item: any): Promise<void> {}
export async function dequeue(_id: number): Promise<void> {}
export async function getAllQueued(): Promise<any[]> { return []; }
export async function getDB(): Promise<any> { return null; }

export interface SyncItem {
  id?: number;
  type: string;
  payload: unknown;
  createdAt: number;
}

// ── Cached audio playback ────────────────��────────────────────────────────────

const VOICE_CACHE = 'fidel-voice-sounds-v1';

let _voiceCache: Cache | null = null;
async function getVoiceCache(): Promise<Cache | null> {
  if (_voiceCache) return _voiceCache;
  if (!('caches' in window)) return null;
  try { _voiceCache = await caches.open(VOICE_CACHE); return _voiceCache; } catch { return null; }
}

// ── AudioContext ──────────────────────────────────────────────────────────────

let _audioCtx: AudioContext | null = null;
let _activeSource: AudioBufferSourceNode | null = null;

function getAudioContext(): AudioContext | null { return _audioCtx; }

function stopActiveSource(): void {
  if (_activeSource) {
    try { _activeSource.stop(); } catch {}
    _activeSource = null;
  }
}

export function unlockAudioContext(): void {
  if (typeof AudioContext === 'undefined') return;
  if (!_audioCtx) _audioCtx = new AudioContext();
  const ctx = _audioCtx;
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  try {
    const buf = ctx.createBuffer(1, 1, 22050);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start(0);
  } catch {}
}

export function stopAllAudio(): void {
  audioQueue.clear();
  stopActiveSource();
  const ctx = getAudioContext();
  if (!ctx) return;
  ctx.suspend().then(() => ctx.resume().catch(() => {})).catch(() => {});
}

async function playDecodedAudio(arrayBuffer: ArrayBuffer, volume: number, mime = 'audio/mpeg'): Promise<void> {
  const ctx = getAudioContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
  try {
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    await new Promise<void>((resolve) => {
      stopActiveSource();
      const src = ctx.createBufferSource();
      const gainNode = ctx.createGain();
      gainNode.gain.value = volume;
      src.buffer = audioBuffer;
      src.connect(gainNode);
      gainNode.connect(ctx.destination);
      _activeSource = src;
      let safetyTimer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (safetyTimer !== null) { clearTimeout(safetyTimer); safetyTimer = null; }
        if (_activeSource === src) _activeSource = null;
        resolve();
      };
      src.onended = () => done();
      src.start(0);
      safetyTimer = setTimeout(done, 4000);
    });
  } catch {
    try {
      const blob = new Blob([arrayBuffer], { type: mime });
      const url = URL.createObjectURL(blob);
      await playHtmlAudio(url, volume);
      URL.revokeObjectURL(url);
    } catch {}
  }
}

async function playAudioBuffer(url: string, volume: number): Promise<void> {
  const ctx = getAudioContext();
  if (!ctx) { await playHtmlAudio(url, volume); return; }
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`fetch failed: ${response.status}`);
    const arrayBuffer = await response.arrayBuffer();
    const mime = url.endsWith('.wav') ? 'audio/wav' : url.endsWith('.m4a') ? 'audio/mp4' : 'audio/mpeg';
    await playDecodedAudio(arrayBuffer, volume, mime);
  } catch {
    await playHtmlAudio(url, volume);
  }
}

async function playHtmlAudio(url: string, volume: number): Promise<void> {
  const audio = new Audio(url);
  audio.volume = volume;
  await new Promise<void>((resolve) => {
    let resolved = false;
    const done = () => { if (!resolved) { resolved = true; resolve(); } };
    audio.onended = () => done();
    audio.onerror = () => done();
    setTimeout(() => done(), 4000);
    audio.play().catch(() => done());
  });
}

export async function playCachedSound(path: string, volume = 1, bypassCache = false): Promise<void> {
  const mime = path.endsWith('.wav') ? 'audio/wav' : path.endsWith('.m4a') ? 'audio/mp4' : 'audio/mpeg';
  const cache = bypassCache ? null : await getVoiceCache();
  if (cache) {
    try {
      const response = await cache.match(path);
      if (response) {
        const arrayBuffer = await response.clone().arrayBuffer();
        if (arrayBuffer.byteLength > 100) {
          const ctx = getAudioContext();
          if (ctx) {
            try { await playDecodedAudio(arrayBuffer, volume, mime); return; } catch {
              cache.delete(path).catch(() => {});
            }
          } else {
            const blob = new Blob([arrayBuffer], { type: mime });
            const url = URL.createObjectURL(blob);
            try { await playHtmlAudio(url, volume); return; } finally { URL.revokeObjectURL(url); }
          }
        } else {
          cache.delete(path).catch(() => {});
        }
      }
    } catch {}
  }
  await playAudioBuffer(path, volume);
}

// ── Voice sound pre-caching ───────────────────────────────────────────────────

const SOUND_FILES = Array.from({ length: 75 }, (_, i) => `${i + 1}`);

const ROOT_SOUND_FILES = [
  '/sounds/aac_ended.mp3',
  '/sounds/aac_locked.mp3',
  '/sounds/aac_resumed.mp3',
  '/sounds/shuffle-audio-TfqyAnvz.mp3',
  '/sounds/start.wav',
  '/sounds/winner.wav',
  '/sounds/notregisterd.m4a',
];

export function getVoiceExt(voice: string): string {
  return voice === 'boy sound' ? '.wav' : '.mp3';
}

export function getVoiceSoundUrls(voice: string): string[] {
  const ext = getVoiceExt(voice);
  return SOUND_FILES.map((f) => `/sounds/${encodeURIComponent(voice)}/${f}${ext}`);
}

export async function getVoiceCacheStatus(voice: string): Promise<{ cached: number; total: number }> {
  const urls = getVoiceSoundUrls(voice);
  if (!('caches' in window)) return { cached: 0, total: urls.length };
  try {
    const cache = await caches.open(VOICE_CACHE);
    let cached = 0;
    for (const url of urls) { if (await cache.match(url)) cached++; }
    return { cached, total: urls.length };
  } catch { return { cached: 0, total: urls.length }; }
}

export async function clearVoiceCache(voice?: string): Promise<void> {
  if (!('caches' in window)) return;
  const cache = await caches.open(VOICE_CACHE);
  if (!voice) {
    const keys = await cache.keys();
    await Promise.all(keys.map(k => cache.delete(k)));
  } else {
    await Promise.all(getVoiceSoundUrls(voice).map(url => cache.delete(url)));
  }
}

export async function downloadVoiceSounds(
  voice: string,
  onProgress?: (cached: number, total: number) => void
): Promise<void> {
  if (!('caches' in window)) return;
  const urls = [...getVoiceSoundUrls(voice), ...ROOT_SOUND_FILES];
  const cache = await caches.open(VOICE_CACHE);
  let done = 0;
  for (const url of urls) {
    if (!await cache.match(url)) {
      try {
        const res = await fetch(url);
        if (res.ok) { try { await cache.put(url, res); } catch {} }
      } catch {}
    }
    done++;
    onProgress?.(done, urls.length);
  }
}

export async function isVoiceFullyCached(voice: string): Promise<boolean> {
  const { cached, total } = await getVoiceCacheStatus(voice);
  return cached >= total;
}

// ── Audio queue ───────────────────────────────────────────────────────────────

export class AudioQueue {
  private queue: Array<() => Promise<void>> = [];
  playing = false;
  private drainResolvers: Array<() => void> = [];
  private _generation = 0;

  enqueue(task: () => Promise<void>): void {
    this.queue.push(task);
    if (!this.playing) { this.playing = true; this.drain(); }
  }

  clear(): void {
    this._generation++;
    this.queue.length = 0;
    this.playing = false;
    this.drainResolvers.splice(0).forEach(r => r());
  }

  waitForDrain(): Promise<void> {
    if (!this.playing && this.queue.length === 0) return Promise.resolve();
    return new Promise(resolve => this.drainResolvers.push(resolve));
  }

  private wrap(task: () => Promise<void>, gen: number): () => Promise<void> {
    return () => { if (this._generation !== gen) return Promise.resolve(); return task(); };
  }

  private async drain(): Promise<void> {
    if (this.queue.length === 0) {
      this.playing = false;
      this.drainResolvers.splice(0).forEach(r => r());
      return;
    }
    this.playing = true;
    const gen = this._generation;
    const task = this.queue.shift()!;
    try { await this.wrap(task, gen)(); } catch { this.playing = false; }
    this.drain();
  }
}

export const audioQueue = new AudioQueue();

export function playNumberSoundQueued(
  number: number,
  voice: string,
  volume?: number,
  onStart?: () => void,
  onEnd?: () => void
): void {
  const ext = getVoiceExt(voice);
  const path = `/sounds/${encodeURIComponent(voice)}/${number}${ext}`;
  stopActiveSource();
  audioQueue.clear();
  audioQueue.enqueue(async () => {
    try {
      onStart?.();
      await playCachedSound(path, volume);
    } catch {
      audioQueue.playing = false;
    } finally {
      onEnd?.();
    }
  });
}

export function playNumberSoundAndWait(number: number, voice: string, volume?: number): Promise<void> {
  const ext = getVoiceExt(voice);
  const path = `/sounds/${encodeURIComponent(voice)}/${number}${ext}`;
  stopActiveSource();
  audioQueue.clear();
  return new Promise<void>((resolve) => {
    audioQueue.enqueue(async () => {
      try { await playCachedSound(path, volume); } catch { audioQueue.playing = false; } finally { resolve(); }
    });
  });
}
