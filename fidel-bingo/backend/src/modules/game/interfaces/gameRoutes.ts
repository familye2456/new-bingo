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
// Paginated: ?page=1&limit=20 (max 50 per page)
router.get('/mine', async (req: AuthRequest, res: Response) => {
  const gcRepo = AppDataSource.getRepository(GameCartela);
  const gameRepo = AppDataSource.getRepository(Game);

  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  // Allow up to 500 per page so the dashboard can fetch all games in one pass.
  const limit = Math.min(500, Math.max(1, parseInt(req.query.limit as string) || 50));
  const offset = (page - 1) * limit;

  // Find all game IDs for this user, paginated, ordered newest first
  const [gameCartelas, totalCartelas] = await gcRepo
    .createQueryBuilder('gc')
    .where('gc.userId = :userId', { userId: req.user!.id })
    .select(['gc.gameId', 'gc.betAmount', 'gc.joinedAt'])
    .orderBy('gc.joinedAt', 'DESC')
    .skip(offset)
    .take(limit)
    .getManyAndCount();

  if (gameCartelas.length === 0) {
    return res.json({ success: true, data: [], pagination: { page, limit, total: totalCartelas, pages: Math.ceil(totalCartelas / limit) } });
  }

  const gameIds = [...new Set(gameCartelas.map((gc) => gc.gameId))];
  // Narrow the select: exclude large array columns (numberSequence, previousSequence, calledNumbers)
  const games = await gameRepo
    .createQueryBuilder('g')
    .leftJoin('g.creator', 'creator')
    .select([
      'g.id', 'g.gameNumber', 'g.status', 'g.gameType',
      'g.betAmount', 'g.housePercentage', 'g.totalBets', 'g.prizePool', 'g.houseCut',
      'g.winnerIds', 'g.playerCount', 'g.cartelaCount', 'g.winPattern',
      'g.startedAt', 'g.finishedAt', 'g.createdAt', 'g.creatorId',
      'creator.username',
    ])
    .where('g.id IN (:...gameIds)', { gameIds })
    .orderBy('g.createdAt', 'DESC')
    .getMany();

  const betMap = new Map<string, number>();
  for (const gc of gameCartelas) betMap.set(gc.gameId, Number(gc.betAmount));

  const data = games.map((g) => ({
    ...g,
    creator: undefined,
    myBet: betMap.get(g.id) ?? 0,
    isWinner: g.winnerIds?.includes(req.user!.id) ?? false,
    createdByUsername: g.creator?.username ?? null,
  }));

  res.json({
    success: true,
    data,
    pagination: { page, limit, total: totalCartelas, pages: Math.ceil(totalCartelas / limit) },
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
