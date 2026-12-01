import { Router } from 'express';
import { authenticate, authorize } from '../../../shared/middleware/authMiddleware';
import { createGame, joinGame, startGame, callNumber, markNumber, claimBingo, getGame, listGames, finishGame, resetGame, checkCartela, setTargetCartela, getGlobalSequence, regenerateGlobalSequence, detectWinner } from './GameController';
import { AppDataSource } from '../../../config/database';
import { GameCartela } from '../domain/GameCartela';
import { Game } from '../domain/Game';
import { AuthRequest } from '../../../shared/middleware/authMiddleware';
import { Response } from 'express';

const router = Router();

router.use(authenticate);

// Games the current user participated in (via userId on game_cartelas)
// Paginated over DISTINCT games (not cartela rows): ?page=1&limit=50 (max 500 per page; limit=all returns everything)
router.get('/mine', async (req: AuthRequest, res: Response) => {
  const gcRepo = AppDataSource.getRepository(GameCartela);
  const gameRepo = AppDataSource.getRepository(Game);
  const userId = req.user!.id;

  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const rawLimit = req.query.limit as string | undefined;
  const wantAll = rawLimit === 'all';
  const limit = wantAll ? null : Math.min(500, Math.max(1, parseInt(rawLimit || '') || 50));
  const offset = wantAll ? 0 : (page - 1) * (limit as number);

  // Optional date=today filter — EAT midnight boundary (matches admin overview)
  let dateFilter = '';
  let dateParams: Record<string, Date> = {};
  if (req.query.date === 'today') {
    const EAT_OFFSET_HOURS = 3;
    const DAY_MS = 24 * 60 * 60 * 1000;
    const now = new Date();
    const nowEAT = new Date(now.getTime() + EAT_OFFSET_HOURS * 3600 * 1000);
    nowEAT.setUTCHours(0, 0, 0, 0);
    const periodStart = new Date(nowEAT.getTime() - EAT_OFFSET_HOURS * 3600 * 1000);
    const periodEnd = new Date(periodStart.getTime() + DAY_MS);
    dateFilter = ' AND g.created_at >= :periodStart AND g.created_at < :periodEnd';
    dateParams = { periodStart, periodEnd };
  }

  // Only games this user has at least one cartela in
  const userGames = () => gameRepo
    .createQueryBuilder('g')
    .where(`g.id IN (SELECT gc.game_id FROM game_cartelas gc WHERE gc.user_id = :userId)${dateFilter}`, { userId, ...dateParams });

  // Total counts DISTINCT games, not cartela rows
  const total = await userGames().getCount();

  // Narrow the select: exclude large array columns (numberSequence, previousSequence, calledNumbers)
  const gamesQb = userGames()
    .leftJoin('g.creator', 'creator')
    .select([
      'g.id', 'g.gameNumber', 'g.status', 'g.gameType',
      'g.betAmount', 'g.housePercentage', 'g.totalBets', 'g.prizePool', 'g.houseCut',
      'g.winnerIds', 'g.playerCount', 'g.cartelaCount', 'g.winPattern',
      'g.startedAt', 'g.finishedAt', 'g.createdAt', 'g.creatorId',
      'creator.username',
    ])
    .orderBy('g.createdAt', 'DESC')
    .addOrderBy('g.id', 'ASC');
  if (!wantAll) gamesQb.skip(offset).take(limit as number);
  const games = await gamesQb.getMany();

  if (games.length === 0) {
    const effLimit = wantAll ? Math.max(total, 1) : (limit as number);
    return res.json({ success: true, data: [], pagination: { page, limit: effLimit, total, pages: Math.max(1, Math.ceil(total / effLimit)) } });
  }

  // Sum this user's bet per game (a user can hold several cartelas in one game)
  const gameIds = games.map((g) => g.id);
  const myBetMap = new Map<string, number>();
  const betRows = await gcRepo
    .createQueryBuilder('gc')
    .select('gc.gameId', 'gameId')
    .addSelect('SUM(gc.betAmount)', 'myBet')
    .where('gc.userId = :userId', { userId })
    .andWhere('gc.gameId IN (:...gameIds)', { gameIds })
    .groupBy('gc.gameId')
    .getRawMany();
  for (const row of betRows) myBetMap.set(row.gameId, Number(row.myBet));

  const data = games.map((g) => ({
    ...g,
    numberSequence: undefined,
    previousSequence: undefined,
    creator: undefined,
    myBet: myBetMap.get(g.id) ?? 0,
    isWinner: g.winnerIds?.includes(userId) ?? false,
    createdByUsername: g.creator?.username ?? null,
  }));

  const effLimit = wantAll ? Math.max(total, 1) : (limit as number);
  res.json({
    success: true,
    data,
    pagination: { page, limit: effLimit, total, pages: Math.max(1, Math.ceil(total / effLimit)) },
  });
});

router.get('/', listGames);
// Only players (not admins) can create games
router.post('/', authorize('player', 'operator'), createGame);

// Admin: global sequence management & win detection
// Players also need GET access — prefetchGlobalSequence is called before game creation
// so offline games use the same sequence the server will assign.
router.get('/global-sequence', authorize('admin', 'agent', 'player'), getGlobalSequence);
router.post('/global-sequence/regenerate', authorize('admin'), regenerateGlobalSequence);
router.post('/detect-winner', authorize('admin', 'agent'), detectWinner);

router.get('/:gameId', getGame);
router.post('/:gameId/join', joinGame);
router.post('/:gameId/start', startGame);
router.post('/:gameId/call', callNumber);
router.post('/:gameId/reset', resetGame);
router.get('/:gameId/check/:cardNumber', checkCartela);
router.post('/:gameId/finish', finishGame);
router.post('/:gameId/bingo', claimBingo);
router.patch('/:gameId/target-cartela', authorize('admin'), setTargetCartela);
router.post('/cartelas/:cartelaId/mark', markNumber);

// Get cartelas linked to a game (for the current user)
router.get('/:gameId/cartelas', async (req: AuthRequest, res: Response) => {
  const gcRepo = AppDataSource.getRepository(GameCartela);
  const gameId = req.params.gameId;
  const entries = req.user!.role === 'admin'
    ? await gcRepo.find({ where: { gameId }, relations: ['userCartela'] })
    : await gcRepo.find({ where: { gameId, userId: req.user!.id }, relations: ['userCartela'] });
  res.json({ success: true, data: entries.map((e) => ({ ...e.userCartela, betAmount: e.betAmount })) });
});

export default router;
