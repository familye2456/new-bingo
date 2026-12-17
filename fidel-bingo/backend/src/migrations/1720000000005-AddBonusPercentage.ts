/**
 * Migration: AddBonusPercentage
 *
 * What it does:
 *   Adds a `bonus_percentage` NUMERIC(5,2) column (NOT NULL, DEFAULT 50) to the
 *   `users` table. This allows each user to have an individually configured bonus
 *   percentage instead of the globally hardcoded 50%.
 *
 *   All existing users keep the previous default of 50 (i.e. 50% of betAmount),
 *   which matches the old hardcoded behaviour — no data loss, no behaviour change
 *   until an admin explicitly changes a user's percentage.
 *
 * How to run (apply):
 *   npm run migration:run
 *
 * How to roll back (revert):
 *   npm run migration:revert
 *   (Drops the `bonus_percentage` column; existing column data will be lost.)
 *
 * Notes:
 *   - Safe to run on a live database: the ALTER TABLE uses IF NOT EXISTS / IF EXISTS
 *     guards so re-running is idempotent.
 *   - Valid range is 0–100 (enforced at the application layer, not DB level).
 */
import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddBonusPercentage1720000000005 implements MigrationInterface {
  name = 'AddBonusPercentage1720000000005';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "bonus_percentage" NUMERIC(5,2) NOT NULL DEFAULT 50`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "users" DROP COLUMN IF EXISTS "bonus_percentage"`
    );
  }
}
