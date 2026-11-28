import { DataSource } from 'typeorm';
import { env } from './env';
import { User } from '../modules/user/domain/User';
import { Game } from '../modules/game/domain/Game';
import { Cartela } from '../modules/game/domain/Cartela';
import { UserCartela } from '../modules/game/domain/UserCartela';
import { GameCartela } from '../modules/game/domain/GameCartela';
import { Transaction } from '../modules/payment/domain/Transaction';
import { Account } from '../modules/payment/domain/Account';
import { AuditLog } from '../shared/domain/AuditLog';
import { RefreshToken } from '../modules/auth/domain/RefreshToken';
import { GlobalSequence } from '../modules/game/domain/GlobalSequence';

export const AppDataSource = new DataSource({
  type: 'postgres',
  url: env.DATABASE_URL.replace('?sslmode=require', ''),
  ssl: { rejectUnauthorized: false },
  synchronize: false,
  logging: false,
  poolSize: 10,
  connectTimeoutMS: 30000,
  extra: {
    max: 10,
    min: 2,                          // keep 2 warm connections to absorb burst traffic
    idleTimeoutMillis: 30000,        // hold idle connections longer to avoid cold-reconnect storms
    connectionTimeoutMillis: 30000,  // wait up to 30 s for a slot (cold-start wakeup on free tier)
    statement_timeout: 30000,        // cut long queries at 30 s (was 60 s — query cost reduced)
    keepAlive: true,                 // detect stale TCP connections
    keepAliveInitialDelayMillis: 10000,
  },
  entities: [User, Game, Cartela, UserCartela, GameCartela, Transaction, Account, AuditLog, RefreshToken, GlobalSequence],
  migrations: ['dist/migrations/*.js'],
});
