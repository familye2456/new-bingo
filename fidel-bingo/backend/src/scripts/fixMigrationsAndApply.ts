/**
 * One-time script: fixes the migrations table id sequence and applies
 * the two pending migrations (AddAllowedPatterns + AddBonusPercentage).
 *
 * Run with:
 *   npx ts-node -r tsconfig-paths/register src/scripts/fixMigrationsAndApply.ts
 */
import 'reflect-metadata';
import { AppDataSource } from '../config/database';

async function main() {
  await AppDataSource.initialize();
  const qr = AppDataSource.createQueryRunner();

  try {
    // ── Step 1: Fix migrations table id column ──────────────────────────────
    // The id column may be missing its auto-increment default.
    console.log('Checking migrations table id sequence...');
    const [row] = await qr.query(`
      SELECT column_default
      FROM information_schema.columns
      WHERE table_name = 'migrations' AND column_name = 'id'
    `);

    if (!row?.column_default?.includes('nextval')) {
      console.log('  → id column has no sequence, fixing...');
      await qr.query(`CREATE SEQUENCE IF NOT EXISTS migrations_id_seq`);
      await qr.query(`ALTER TABLE migrations ALTER COLUMN id SET DEFAULT nextval('migrations_id_seq')`);
      const [maxRow] = await qr.query(`SELECT COALESCE(MAX(id), 0) AS maxid FROM migrations`);
      const nextVal = Number(maxRow.maxid) + 1;
      await qr.query(`SELECT setval('migrations_id_seq', $1, false)`, [nextVal]);
      console.log(`  → Sequence created, starting at ${nextVal}`);
    } else {
      console.log('  → id column already has a sequence, no fix needed');
    }

    // ── Step 2: Apply migration 4 (AddAllowedPatterns) if not yet recorded ──
    const [already4] = await qr.query(
      `SELECT id FROM migrations WHERE "name" = $1`,
      ['AddAllowedPatterns1720000000004']
    );
    if (!already4) {
      console.log('Applying migration 4: AddAllowedPatterns...');
      await qr.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "allowed_patterns" TEXT[] DEFAULT NULL`);
      await qr.query(
        `INSERT INTO migrations("timestamp", "name") VALUES ($1, $2)`,
        [1720000000004, 'AddAllowedPatterns1720000000004']
      );
      console.log('  → Done');
    } else {
      console.log('Migration 4 already applied, skipping');
    }

    // ── Step 3: Apply migration 5 (AddBonusPercentage) if not yet recorded ──
    const [already5] = await qr.query(
      `SELECT id FROM migrations WHERE "name" = $1`,
      ['AddBonusPercentage1720000000005']
    );
    if (!already5) {
      console.log('Applying migration 5: AddBonusPercentage...');
      await qr.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "bonus_percentage" NUMERIC(5,2) NOT NULL DEFAULT 50`);
      await qr.query(
        `INSERT INTO migrations("timestamp", "name") VALUES ($1, $2)`,
        [1720000000005, 'AddBonusPercentage1720000000005']
      );
      console.log('  → Done');
    } else {
      console.log('Migration 5 already applied, skipping');
    }

    console.log('\nAll done. Database is up to date.');
  } finally {
    await qr.release();
    await AppDataSource.destroy();
  }
}

main().catch((err) => {
  console.error('Script failed:', err);
  process.exit(1);
});
