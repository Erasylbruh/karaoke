/**
 * Manual idempotent CLI script to backfill `audioAssets` from existing `karaokes` documents (Section 9).
 *
 * Usage (from repository root):
 *   npx tsx --env-file=.env.local scripts/migrate-audio-assets.ts [--apply] [--limit N] [--delete-duplicates]
 *
 * Notes:
 * - Default mode is dry-run (no Firestore or Supabase mutations).
 * - `--delete-duplicates` is rejected unless `--apply` is also passed.
 */
import { getAdminDb } from '../lib/firebase/admin.ts';
import { migrateLegacyAudioAssets } from '../lib/audio/migration.ts';

function parseArgs(argv: string[]) {
  const apply = argv.includes('--apply');
  const deleteDuplicates = argv.includes('--delete-duplicates');
  let limit: number | null = null;

  const limitIdx = argv.indexOf('--limit');
  if (limitIdx >= 0) {
    const raw = argv[limitIdx + 1];
    const parsed = Number(raw);
    if (!raw || !Number.isInteger(parsed) || parsed <= 0) {
      throw new Error(`Invalid --limit value: ${raw ?? '(missing)'}`);
    }
    limit = parsed;
  }

  for (const arg of argv) {
    if (arg.startsWith('--limit=')) {
      const parsed = Number(arg.slice('--limit='.length));
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid ${arg}`);
      }
      limit = parsed;
    }
  }

  return { apply, deleteDuplicates, limit };
}

async function main() {
  const { apply, deleteDuplicates, limit } = parseArgs(process.argv.slice(2));
  if (deleteDuplicates && !apply) {
    console.error('Ошибка: флаг --delete-duplicates можно использовать только вместе с --apply');
    process.exit(1);
  }

  const db = getAdminDb();
  const summary = await migrateLegacyAudioAssets(db, {
    apply,
    deleteDuplicates,
    limit,
    log: (line) => console.log(line),
  });

  console.log('\n=== Итог миграции audioAssets ===');
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error('Migration failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
