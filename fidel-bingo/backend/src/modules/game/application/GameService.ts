import { AppDataSource } from '../../../config/database';
import { Game } from '../domain/Game';
import { UserCartela } from '../domain/UserCartela';
import { GameCartela } from '../domain/GameCartela';
import { User } from '../../user/domain/User';
import { Transaction } from '../../payment/domain/Transaction';
import { CartelaGenerator } from './CartelaGenerator';
import { WinnerDetection } from './WinnerDetection';
import { AppError } from '../../../shared/middleware/errorHandler';
import { redisClient } from '../../../config/redis';
import { activeGames } from '../../../shared/infrastructure/metrics';
import { logger } from '../../../shared/infrastructure/logger';
import { env } from '../../../config/env';
import { And, In, LessThan, MoreThanOrEqual } from 'typeorm';
import { GlobalSequence } from '../domain/GlobalSequence';

export interface CreateGameDTO {
  /** IDs from user_cartelas (not the shared cartelas pool) */
  cartelaIds: string[];
  betAmountPerCartela: number;
  winPattern?: string;
  housePercentage?: number;
  createdAt?: string; // Optional: preserve original offline creation timestamp
}

export interface FinishGameResult {
  game: Game;
  /** Card number of the randomly selected bonus cartela (null if no bonus) */
  bonusCardNumber: number | null;
  /** Bonus amount credited (user-configured percentage of betAmount, null if no bonus) */
  bonusAmount: number | null;
}

export class GameService {
  private gameRepo = AppDataSource.getRepository(Game);
  private ucRepo = AppDataSource.getRepository(UserCartela);
  private gcRepo = AppDataSource.getRepository(GameCartela);
  private userRepo = AppDataSource.getRepository(User);
  private gsRepo = AppDataSource.getRepository(GlobalSequence);
  private generator = new CartelaGenerator();
  private winDetector = new WinnerDetection();
  // Per-game mutex: prevents concurrent callNumber executions from producing duplicates
  private callLocks = new Map<string, Promise<unknown>>();
  // Per-game mutex: prevents concurrent finishGame from double-crediting bonuses
  private finishLocks = new Map<string, Promise<unknown>>();

  private shuffleNumbers(previousSequence?: number[]): number[] {
    const doShuffle = (): number[] => {
      const arr = Array.from({ length: 75 }, (_, i) => i + 1);
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
      }
      return arr;
    };

    if (!previousSequence || previousSequence.length === 0) return doShuffle();

    // Keep shuffling until the first 15 numbers share no overlap with the previous sequence's first 15
    const prevFirst = new Set(previousSequence.slice(0, 15));
    let candidate: number[];
    let attempts = 0;
    do {
      candidate = doShuffle();
      attempts++;
    } while (candidate.slice(0, 15).some((n) => prevFirst.has(n)) && attempts < 100);

    return candidate;
  }

  /** Get the sequence for a specific user, creating one if it doesn't exist yet */
  async getGlobalSequence(userId?: string): Promise<GlobalSequence> {
    const key = userId ?? 'singleton';
    let gs = await this.gsRepo.findOne({ where: { id: key } });
    if (!gs || gs.sequence.length !== 75) {
      gs = this.gsRepo.create({ id: key, sequence: this.shuffleNumbers() });
      await this.gsRepo.save(gs);
      logger.info('User sequence initialised', { userId: key });
    }
    return gs;
  }

  /** Regenerate the sequence for a specific user (or global singleton) */
  async regenerateGlobalSequence(userId?: string, previousSequence?: number[]): Promise<GlobalSequence> {
    const key = userId ?? 'singleton';
    let gs = await this.gsRepo.findOne({ where: { id: key } });
    if (!gs) {
      gs = this.gsRepo.create({ id: key, sequence: this.shuffleNumbers(previousSequence) });
    } else {
      gs.sequence = this.shuffleNumbers(previousSequence);
    }
    await this.gsRepo.save(gs);
    logger.info('User sequence regenerated', { userId: key });
    return gs;
  }

  /**
   * Given a list of user_cartela IDs and a win pattern, simulate the sequence
   * and return which cartela wins first.
   *
   * If `gameId` is provided the function uses that game's actual numberSequence
   * (already filtered to only the numbers NOT yet called, so already-called
   * numbers count as already marked).  This is the correct mode when a game is
   * in progress — it tells the admin which cartela will win first from the
   * current state of the board.
   *
   * If `gameId` is omitted the function falls back to the user's pre-generated
   * GlobalSequence, which is the sequence that will be used for their NEXT game.
   */
  async detectWinner(cartelaIds: string[], winPattern: string, userId?: string, gameId?: string): Promise<{
    sequence: number[];
    generatedAt: Date;
    calledNumbers: number[];
    winner: { cardNumber: number; callsNeeded: number } | null;
    rankings: Array<{ cardNumber: number; callsNeeded: number }>;
  }> {
    let sequence: number[];
    let generatedAt: Date;
    let calledNumbers: number[] = [];

    if (gameId) {
      // Use the CURRENT game's sequence so the admin sees real called numbers
      const game = await this.gameRepo.findOne({ where: { id: gameId } });
      if (!game) throw new AppError(404, 'GAME_NOT_FOUND', 'Game not found');
      if (!game.numberSequence || game.numberSequence.length !== 75) {
        throw new AppError(400, 'BAD_SEQUENCE', 'Game has no valid number sequence');
      }
      sequence = game.numberSequence;
      calledNumbers = game.calledNumbers ?? [];
      generatedAt = game.createdAt ?? new Date();
    } else {
      // Fallback: next-game prediction using GlobalSequence
      const targetUserId = userId ?? (cartelaIds.length > 0
        ? (await this.ucRepo.findOne({ where: { id: cartelaIds[0] } }))?.userId
        : undefined);
      const gs = await this.getGlobalSequence(targetUserId);
      sequence = gs.sequence;
      generatedAt = gs.generatedAt;
    }

    const cartelas = await this.ucRepo.find({ where: { id: In(cartelaIds) } });
    if (cartelas.length === 0) {
      return { sequence, generatedAt, calledNumbers, winner: null, rankings: [] };
    }

    // Load the user's allowed patterns (per-user line count config)
    const ownerUserId = userId ?? cartelas[0]?.userId;
    let allowedPatterns: string[] | null = null;
    if (ownerUserId) {
      const owner = await AppDataSource.getRepository(User).findOne({ where: { id: ownerUserId } });
      allowedPatterns = owner?.allowedPatterns ?? null;
    }

    const calledSet = new Set(calledNumbers);
    const rankings: Array<{ cardNumber: number; callsNeeded: number }> = [];

    for (const uc of cartelas) {
      // Skip cartelas that have no numbers (unassigned / incomplete rows)
      if (!uc.numbers || uc.numbers.length !== 25) continue;

      // Pre-mark numbers already called in the current game
      const mask: boolean[] = uc.numbers.map((n, i) => i === 12 || calledSet.has(n));
      let callsNeeded: number;

      // Check if already won with existing called numbers
      if (this.winDetector.checkWin(mask, winPattern, allowedPatterns)) {
        callsNeeded = calledNumbers.length;
      } else {
        callsNeeded = 75; // worst case — never wins within sequence

        // Only iterate over numbers not yet called
        for (let i = calledNumbers.length; i < sequence.length; i++) {
          const called = sequence[i];
          for (let j = 0; j < 25; j++) {
            if (j !== 12 && uc.numbers[j] === called) mask[j] = true;
          }
          if (this.winDetector.checkWin(mask, winPattern, allowedPatterns)) {
            callsNeeded = i + 1;
            break;
          }
        }
      }
      rankings.push({ cardNumber: uc.cardNumber ?? 0, callsNeeded });
    }

    rankings.sort((a, b) => a.callsNeeded - b.callsNeeded);
    return {
      sequence,
      generatedAt,
      calledNumbers,
      winner: rankings[0] ?? null,
      rankings,
    };
  }

  async createGame(userId: string, dto: CreateGameDTO): Promise<Game> {
    if (!dto.cartelaIds || dto.cartelaIds.length === 0)
      throw new AppError(400, 'NO_CARTELAS', 'Select at least one cartela');
    if (dto.betAmountPerCartela <= 0)
      throw new AppError(400, 'INVALID_BET', 'Invalid bet amount');

    // Validate createdAt if provided (must not be in the future)
    if (dto.createdAt) {
      const providedDate = new Date(dto.createdAt);
      const now = new Date();
      if (isNaN(providedDate.getTime())) {
        throw new AppError(400, 'INVALID_DATE', 'Invalid createdAt timestamp');
      }
      if (providedDate.getTime() > now.getTime()) {
        throw new AppError(400, 'FUTURE_DATE', 'createdAt cannot be in the future');
      }
    }

    // Verify all selected user_cartelas belong to this user
    const [user, ownedUCs, userGameCount] = await Promise.all([
      this.userRepo.findOne({ where: { id: userId }, select: ['id', 'paymentType', 'balance', 'creditLimit', 'cartelaBonusEnabled'] }),
      this.ucRepo.find({ where: dto.cartelaIds.map((id) => ({ id, userId })) }),
      this.gameRepo.count({ where: { creatorId: userId } }),
    ]);

    if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
    if (user.status === 'suspended' || user.status === 'banned')
      throw new AppError(403, 'ACCOUNT_BLOCKED', 'Your account is suspended');
    if (ownedUCs.length !== dto.cartelaIds.length)
      throw new AppError(403, 'FORBIDDEN', 'One or more cartelas do not belong to you');

    const totalCost = dto.betAmountPerCartela * dto.cartelaIds.length;
    const HOUSE_PCT = (dto.housePercentage != null && dto.housePercentage >= 10 && dto.housePercentage <= 45)
      ? dto.housePercentage : env.HOUSE_PERCENTAGE;
    const houseCut = Math.ceil(totalCost * (HOUSE_PCT / 100));

    // Both prepaid and postpaid users must have sufficient balance
    if (Number(user.balance) < houseCut)
      throw new AppError(400, 'INSUFFICIENT_BALANCE', 'Insufficient balance');

    return AppDataSource.transaction(async (manager) => {
      // Use the user's pre-generated sequence so admin can predict the winner
      const gs = await this.getGlobalSequence(userId);
      const game = manager.create(Game, {
        creatorId: userId,
        gameNumber: userGameCount + 1,
        betAmount: dto.betAmountPerCartela,
        housePercentage: HOUSE_PCT,
        winPattern: dto.winPattern ?? 'any',
        status: 'active',
        calledNumbers: [],
        numberSequence: gs.sequence,
        previousSequence: gs.sequence,
        winnerIds: [],
        cartelaCount: ownedUCs.length,
        totalBets: totalCost,
        prizePool: totalCost - houseCut,
        houseCut,
        ...(dto.createdAt && { createdAt: new Date(dto.createdAt) }),
      });

      const [savedGame] = await Promise.all([
        manager.save(game),
        manager.decrement(User, { id: userId }, 'balance', houseCut),
      ]);

      await Promise.all([
        manager.save(
          dto.cartelaIds.map((ucId) =>
            manager.create(GameCartela, {
              gameId: savedGame.id,
              userCartelaId: ucId,
              userId,
              betAmount: dto.betAmountPerCartela,
            })
          )
        ),
        manager.save(
          manager.create(Transaction, {
            userId, gameId: savedGame.id, transactionType: 'bet',
            amount: houseCut, status: 'completed',
            description: `House fee for game ${savedGame.id}`,
            processedAt: new Date(),
          })
        ),
      ]);

      // Regenerate this user's sequence immediately so the next game has a fresh one
      // Pass the current sequence so the new one is guaranteed to differ from it
      await this.regenerateGlobalSequence(userId, gs.sequence);

      activeGames.inc();
      logger.info('Game created', { gameId: savedGame.id, userId });
      return savedGame;
    });
  }

  async checkCartela(gameId: string, cardNumber: number): Promise<{
    registered: boolean;
    cardNumber: number;
    numbers?: number[];
    patternMask?: boolean[];
    isWinner: boolean;
    winPattern: string | null;
    /** The pattern this game was configured to win on */
    requiredPattern?: string;
  }> {
    const game = await this.gameRepo.findOne({ where: { id: gameId } });
    if (!game) throw new AppError(404, 'GAME_NOT_FOUND', 'Game not found');

    // Find user_cartela by card number linked to this game
    const gc = await this.gcRepo
      .createQueryBuilder('gc')
      .innerJoin('gc.userCartela', 'uc')
      .where('gc.gameId = :gameId', { gameId })
      .andWhere('uc.cardNumber = :cardNumber', { cardNumber })
      .select(['gc.userCartelaId', 'gc.userId'])
      .getRawOne();

    if (!gc) return { registered: false, cardNumber, isWinner: false, winPattern: null, requiredPattern: game.winPattern };

    const uc = await this.ucRepo.findOne({ where: { id: gc.gc_user_cartela_id } });
    if (!uc) return { registered: false, cardNumber, isWinner: false, winPattern: null, requiredPattern: game.winPattern };

    const mask = uc.numbers.map((n, i) =>
      i === 12 ? true : game.calledNumbers.includes(n)
    );

    // Zero-match win: if 15+ numbers have been called and none appear on this cartela
    // (excluding the free center), the cartela wins with pattern 'zeroMatch'
    const calledSet = new Set(game.calledNumbers);
    const nonCenterNumbers = uc.numbers.filter((_, i) => i !== 12);
    const matchCount = nonCenterNumbers.filter(n => calledSet.has(n)).length;
    const isZeroMatch = game.calledNumbers.length >= 15 && matchCount === 0;

    // Load per-user allowed patterns for line counting
    const owner = await AppDataSource.getRepository(User).findOne({ where: { id: uc.userId } });
    const allowedPatterns = owner?.allowedPatterns ?? null;

    const winPattern = isZeroMatch ? 'zeroMatch' : this.winDetector.getWinPattern(mask);
    const isWinner = isZeroMatch || this.winDetector.checkWin(mask, game.winPattern, allowedPatterns);

    return { registered: true, cardNumber, numbers: uc.numbers, patternMask: mask, isWinner, winPattern, requiredPattern: game.winPattern };
  }

  async callNumber(gameId: string, userId: string): Promise<{ number: number; remaining: number }> {
    // Serialize concurrent calls for the same game to prevent duplicate number emission
    const prev = this.callLocks.get(gameId) ?? Promise.resolve();
    let resolveLock!: () => void;
    const lock = new Promise<void>((r) => { resolveLock = r; });
    this.callLocks.set(gameId, prev.then(() => lock));

    await prev;
    try {
      const game = await this.gameRepo.findOne({ where: { id: gameId } });
      if (!game) throw new AppError(404, 'GAME_NOT_FOUND', 'Game not found');
      if (game.creatorId !== userId) throw new AppError(403, 'FORBIDDEN', 'Only creator can call numbers');
      if (game.status !== 'active') throw new AppError(400, 'INVALID_STATE', 'Game is not active');

      const nextIndex = game.calledNumbers.length;
      if (nextIndex >= 75) throw new AppError(400, 'NO_NUMBERS_LEFT', 'All numbers have been called');

      const sequence = game.numberSequence?.length === 75 ? game.numberSequence : this.shuffleNumbers(game.previousSequence);
      const number = sequence[nextIndex];
      game.calledNumbers = [...game.calledNumbers, number];
      if (game.numberSequence?.length !== 75) game.numberSequence = sequence;
      await this.gameRepo.save(game);

      try { await redisClient.setEx(`game:${gameId}`, 3600, JSON.stringify(game)); } catch {}
      return { number, remaining: 75 - game.calledNumbers.length };
    } finally {
      resolveLock();
    }
  }

  /**
   * Admin-only: set a target cartela that should win next.
   * Reorders the remaining (uncalled) portion of the sequence so that all
   * numbers the target cartela still needs come first, in a random order,
   * followed by the remaining numbers in their original shuffled order.
   * The already-called portion of the sequence is never touched.
   */
  async setTargetCartela(gameId: string, cartelaId: string | null): Promise<Game> {
    const game = await this.gameRepo.findOne({ where: { id: gameId } });
    if (!game) throw new AppError(404, 'GAME_NOT_FOUND', 'Game not found');
    if (game.status !== 'active') throw new AppError(400, 'INVALID_STATE', 'Game must be active');

    // Clearing the target
    if (cartelaId === null) {
      game.targetCartelaId = null;
      await this.gameRepo.save(game);
      try { await redisClient.setEx(`game:${gameId}`, 3600, JSON.stringify(game)); } catch {}
      return game;
    }

    const uc = await this.ucRepo.findOne({ where: { id: cartelaId } });
    if (!uc) throw new AppError(404, 'CARTELA_NOT_FOUND', 'Cartela not found');

    // Numbers this cartela still needs (not yet called, free space at index 12 excluded)
    const needed = uc.numbers.filter((n, i) => i !== 12 && !game.calledNumbers.includes(n));

    if (needed.length === 0) {
      // Cartela already has all numbers — just record the target, no reorder needed
      game.targetCartelaId = cartelaId;
      await this.gameRepo.save(game);
      return game;
    }

    // Build new sequence: keep already-called part, then needed numbers first, then the rest
    const nextIndex = game.calledNumbers.length;
    const remaining = game.numberSequence.slice(nextIndex).filter(n => !needed.includes(n));

    // Shuffle the needed numbers so their order isn't predictable
    const shuffledNeeded = [...needed];
    for (let i = shuffledNeeded.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffledNeeded[i], shuffledNeeded[j]] = [shuffledNeeded[j], shuffledNeeded[i]];
    }

    game.numberSequence = [
      ...game.numberSequence.slice(0, nextIndex),
      ...shuffledNeeded,
      ...remaining,
    ];
    game.targetCartelaId = cartelaId;

    await this.gameRepo.save(game);
    try { await redisClient.setEx(`game:${gameId}`, 3600, JSON.stringify(game)); } catch {}
    logger.info('Target cartela set', { gameId, cartelaId, neededCount: needed.length });
    return game;
  }

  async markNumber(userCartelaId: string, userId: string, number: number): Promise<{ isWinner: boolean; pattern: string | null }> {
    const uc = await this.ucRepo.findOne({ where: { id: userCartelaId, userId } });
    if (!uc) throw new AppError(404, 'CARTELA_NOT_FOUND', 'Cartela not found or not yours');

    // Find the active game this cartela belongs to so we can verify the number was called
    const gc = await this.gcRepo.findOne({ where: { userCartelaId, userId } });
    let gameWinPattern: string | null = null;
    if (gc) {
      const game = await this.gameRepo.findOne({
        where: { id: gc.gameId },
        select: ['id', 'calledNumbers', 'status', 'winPattern'],
      });
      // Only allow marking a number that the game has actually called
      if (game && !game.calledNumbers.includes(number)) {
        throw new AppError(400, 'NUMBER_NOT_CALLED', 'That number has not been called yet');
      }
      gameWinPattern = game?.winPattern ?? null;
    }

    const idx = uc.numbers.indexOf(number);
    if (idx !== -1) uc.patternMask[idx] = true;

    // A win is only valid against the pattern the game was configured with
    let pattern: string | null = null;
    if (gameWinPattern) {
      const owner = await AppDataSource.getRepository(User).findOne({ where: { id: uc.userId } });
      const allowedPatterns = owner?.allowedPatterns ?? null;
      if (this.winDetector.checkWin(uc.patternMask, gameWinPattern, allowedPatterns)) {
        pattern = this.winDetector.getWinPattern(uc.patternMask) ?? gameWinPattern;
      }
    } else {
      // Not part of a game — fall back to any completed pattern
      pattern = this.winDetector.getWinPattern(uc.patternMask);
    }
    if (pattern) { uc.isWinner = true; uc.winPattern = pattern; }

    await this.ucRepo.save(uc);
    return { isWinner: !!pattern, pattern };
  }

  async claimBingo(gameId: string, userCartelaId: string, userId: string): Promise<{ valid: boolean; amount: number }> {
    const uc = await this.ucRepo.findOne({ where: { id: userCartelaId, userId } });
    if (!uc) throw new AppError(404, 'CARTELA_NOT_FOUND', 'Cartela not found');

    const game = await this.gameRepo.findOne({ where: { id: gameId } });
    if (!game || game.status !== 'active') throw new AppError(400, 'INVALID_CLAIM', 'Invalid game state');

    // Verify this cartela is actually registered in this game
    const gc = await this.gcRepo.findOne({ where: { gameId, userCartelaId, userId } });
    if (!gc) throw new AppError(403, 'FORBIDDEN', 'This cartela is not registered in this game');

    // Recompute the pattern mask server-side from actual called numbers — never trust the client mask
    const calledSet = new Set(game.calledNumbers);
    const serverMask = uc.numbers.map((n, i) => i === 12 ? true : calledSet.has(n));

    // Zero-match win: 15+ numbers called and none match this cartela (excluding free center)
    const nonCenterNumbers = uc.numbers.filter((_, i) => i !== 12);
    const matchCount = nonCenterNumbers.filter(n => calledSet.has(n)).length;
    const isZeroMatch = game.calledNumbers.length >= 15 && matchCount === 0;

    // A claim is only valid against the pattern the game was configured with
    let pattern: string | null = null;
    if (isZeroMatch) {
      pattern = 'zeroMatch';
    } else {
      const owner = await AppDataSource.getRepository(User).findOne({ where: { id: uc.userId } });
      const allowedPatterns = owner?.allowedPatterns ?? null;
      if (this.winDetector.checkWin(serverMask, game.winPattern, allowedPatterns)) {
        pattern = this.winDetector.getWinPattern(serverMask) ?? game.winPattern;
      }
    }
    if (!pattern) throw new AppError(400, 'NO_WIN', 'No winning pattern detected');

    return AppDataSource.transaction(async (manager) => {
      const existingWinners = game.winnerIds.length;
      const rawShareAmount = existingWinners === 0 ? game.prizePool : game.prizePool / (existingWinners + 1);
      // Round down to nearest 10 (e.g. 253 → 250)
      const shareAmount = Math.floor(rawShareAmount / 10) * 10;

      uc.isWinner = true;
      uc.winPattern = pattern;
      uc.winAmount = shareAmount;
      await manager.save(uc);

      game.winnerIds = [...game.winnerIds, userId];
      game.status = 'finished';
      game.finishedAt = new Date();
      await manager.save(game);

      await manager.increment(User, { id: userId }, 'balance', shareAmount);
      await manager.save(manager.create(Transaction, {
        userId, gameId, transactionType: 'win',
        amount: shareAmount, status: 'completed',
        description: `Win for game ${gameId}`,
        processedAt: new Date(),
      }));

      activeGames.dec();
      logger.info('Bingo claimed', { gameId, userId, amount: shareAmount });

      return { valid: true, amount: shareAmount };
    });
  }

  async finishGame(gameId: string, userId: string): Promise<FinishGameResult> {
    // Serialize concurrent finish requests for the same game to prevent
    // double bonus credits or double status updates
    const prev = this.finishLocks.get(gameId) ?? Promise.resolve();
    let resolveLock!: () => void;
    const lock = new Promise<void>((r) => { resolveLock = r; });
    this.finishLocks.set(gameId, prev.then(() => lock));

    await prev;
    try {
      return await this._finishGame(gameId, userId);
    } finally {
      resolveLock();
      // Clean up the lock entry once settled so the map doesn't grow forever
      this.finishLocks.delete(gameId);
    }
  }

  private async _finishGame(gameId: string, userId: string): Promise<FinishGameResult> {
    const game = await this.gameRepo.findOne({ where: { id: gameId } });
    if (!game) throw new AppError(404, 'GAME_NOT_FOUND', 'Game not found');
    if (game.creatorId !== userId) throw new AppError(403, 'FORBIDDEN', 'Only creator can finish the game');
    if (game.status === 'finished' || game.status === 'cancelled')
      throw new AppError(400, 'INVALID_STATE', 'Game is already ended');

    // Check if user is eligible for bonus cartela
    const user = await this.userRepo.findOne({
      where: { id: userId },
      select: ['id', 'cartelaBonusEnabled', 'bonusPercentage'],
    });
    
    logger.info('Finishing game - user bonus check', { userId, cartelaBonusEnabled: user?.cartelaBonusEnabled, betAmount: game.betAmount });

    // Find the cartelas used in this game (to pick bonus from)
    let bonusCardNumber: number | null = null;
    let bonusAmount: number | null = null;

    if (user?.cartelaBonusEnabled && game.betAmount > 0) {
      // Get the cartelas registered in this game for this user
      const gameCartelas = await this.gcRepo.find({
        where: { gameId, userId },
        relations: ['userCartela'],
      });
      const eligible = gameCartelas
        .filter((gc) => gc.userCartela?.cardNumber != null)
        .map((gc) => gc.userCartela!);

      logger.info('Eligible cartelas for bonus', { gameId, eligibleCount: eligible.length });

      if (eligible.length > 0) {
        // Pick one at random from the game's cartelas
        const picked = eligible[Math.floor(Math.random() * eligible.length)];
        bonusCardNumber = picked.cardNumber ?? null;
        // Credit the user-configured percentage of the cartela price as the bonus.
        // bonusPercentage is stored as a plain number (e.g. 50 = 50%). Default is 50.
        const pct = Number(user.bonusPercentage ?? 50);
        bonusAmount = Math.floor(Number(game.betAmount) * (pct / 100));
        logger.info('Bonus cartela picked', { bonusCardNumber, bonusAmount });
      }
    }

    return AppDataSource.transaction(async (manager) => {
      game.status = 'finished';
      game.finishedAt = new Date();
      await manager.save(game);

      // Credit bonus balance and record transaction
      if (bonusCardNumber != null && bonusAmount != null) {
        await Promise.all([
          manager.increment(User, { id: userId }, 'balance', bonusAmount),
          manager.save(
            manager.create(Transaction, {
              userId,
              gameId,
              transactionType: 'bonus',
              amount: bonusAmount,
              status: 'completed',
              description: `Bonus cartela #${bonusCardNumber} for game ${gameId}`,
              processedAt: new Date(),
            })
          ),
        ]);
        logger.info('Bonus cartela credited on finish', { gameId, userId, bonusCardNumber, bonusAmount });
      }

      try { await redisClient.del(`game:${gameId}`); } catch {}
      activeGames.dec();
      logger.info('Game finished manually', { gameId, userId });
      return { game, bonusCardNumber, bonusAmount };
    });
  }

  async resetGame(gameId: string, userId: string): Promise<void> {
    const game = await this.gameRepo.findOne({ where: { id: gameId } });
    if (!game) throw new AppError(404, 'GAME_NOT_FOUND', 'Game not found');
    if (game.status !== 'active') throw new AppError(400, 'INVALID_STATE', 'Game is not active');
    game.calledNumbers = [];
    // Keep the existing numberSequence so the call order is preserved on reset
    await this.gameRepo.save(game);
    try { await redisClient.setEx(`game:${gameId}`, 3600, JSON.stringify(game)); } catch {}
  }

  async startGame(gameId: string, userId: string): Promise<Game> {
    const game = await this.gameRepo.findOne({ where: { id: gameId } });
    if (!game) throw new AppError(404, 'GAME_NOT_FOUND', 'Game not found');
    if (game.creatorId !== userId) throw new AppError(403, 'FORBIDDEN', 'Only creator can start the game');
    if (game.status !== 'pending') throw new AppError(400, 'INVALID_STATE', 'Game cannot be started');
    game.status = 'active';
    game.startedAt = new Date();
    await this.gameRepo.save(game);
    try { await redisClient.setEx(`game:${gameId}`, 3600, JSON.stringify(game)); } catch {}
    logger.info('Game started', { gameId });
    return game;
  }

  async joinGame(gameId: string, userId: string, cartelaCount: number): Promise<UserCartela[]> {
    const game = await this.gameRepo.findOne({ where: { id: gameId } });
    if (!game || game.status !== 'pending') throw new AppError(400, 'GAME_NOT_JOINABLE', 'Game is not joinable');

    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'User not found');

    const totalCost = game.betAmount * cartelaCount;
    if (user.balance < totalCost)
      throw new AppError(400, 'INSUFFICIENT_BALANCE', 'Insufficient balance');

    return AppDataSource.transaction(async (manager) => {
      const ucs: UserCartela[] = [];
      for (let i = 0; i < cartelaCount; i++) {
        const patternMask = Array(25).fill(false);
        patternMask[12] = true;
        const uc = manager.create(UserCartela, {
          userId,
          numbers: this.generator.generate(),
          patternMask,
          isActive: true,
          isWinner: false,
        });
        const savedUc = await manager.save(uc);
        await manager.save(manager.create(GameCartela, {
          gameId, userCartelaId: savedUc.id, userId, betAmount: game.betAmount,
        }));
        ucs.push(savedUc);
      }

      await manager.decrement(User, { id: userId }, 'balance', totalCost);
      await manager.increment(Game, { id: gameId }, 'totalBets', totalCost);
      await manager.increment(Game, { id: gameId }, 'cartelaCount', cartelaCount);

      const updatedGame = await manager.findOne(Game, { where: { id: gameId } });
      if (updatedGame) {
        updatedGame.prizePool = updatedGame.totalBets - Math.ceil(updatedGame.totalBets * (updatedGame.housePercentage / 100));
        updatedGame.houseCut = Math.ceil(updatedGame.totalBets * (updatedGame.housePercentage / 100));
        await manager.save(updatedGame);
      }

      await manager.save(manager.create(Transaction, {
        userId, gameId, transactionType: 'bet',
        amount: totalCost, status: 'completed',
        description: `Joined game ${gameId}`, processedAt: new Date(),
      }));

      return ucs;
    });
  }

  async getGame(gameId: string): Promise<Game> {
    try {
      const cached = await redisClient.get(`game:${gameId}`);
      if (cached) return JSON.parse(cached);
    } catch {}
    const game = await this.gameRepo.findOne({ where: { id: gameId } });
    if (!game) throw new AppError(404, 'GAME_NOT_FOUND', 'Game not found');
    return game;
  }

  async listGames(status?: string, userId?: string, date?: string): Promise<Game[]> {
    const where: any = {};
    if (status) where.status = status as Game['status'];
    if (userId) where.creatorId = userId;

    // When filtering by date, skip the take limit so all matching games are returned
    if (date === 'today') {
      // Day boundary = midnight EAT (Ethiopia, UTC+3) = 21:00 UTC previous calendar day.
      // e.g. 2026-11-30 00:00 EAT = 2026-11-29 21:00 UTC
      const EAT_OFFSET_HOURS = 3;
      const DAY_MS = 24 * 60 * 60 * 1000;
      const now = new Date();
      // Shift now into EAT, then floor to midnight, then shift back to UTC
      const nowEAT = new Date(now.getTime() + EAT_OFFSET_HOURS * 3600 * 1000);
      nowEAT.setUTCHours(0, 0, 0, 0);
      const periodStart = new Date(nowEAT.getTime() - EAT_OFFSET_HOURS * 3600 * 1000);
      const periodEnd = new Date(periodStart.getTime() + DAY_MS);
      where.createdAt = And(MoreThanOrEqual(periodStart), LessThan(periodEnd));
      return this.gameRepo.find({ where, order: { createdAt: 'DESC' } });
    }

    // When filtering by a specific user, return all games (no date cap)
    if (userId) {
      return this.gameRepo.find({ where, order: { createdAt: 'DESC' } });
    }

    return this.gameRepo.find({ where, order: { createdAt: 'DESC' }, take: 50 });
  }

}
