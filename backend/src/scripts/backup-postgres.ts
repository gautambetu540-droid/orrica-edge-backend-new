import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { prisma } from '../prisma/client';
import {
  PRISMA_TO_FIRESTORE_MAPPINGS,
  serializeRecordForFirestore,
} from '../migration/firestoreSchema';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

export interface PostgresBackupManifest {
  createdAt: string;
  source: 'postgresql';
  modelsCount: number;
  totalRows: number;
  tableCounts: Record<string, number>;
  checksumSha256: string;
  tables: Record<string, Array<Record<string, any>>>;
}

export async function createPostgresBackup(outputDir?: string): Promise<{
  backupFile: string;
  manifest: PostgresBackupManifest;
}> {
  const backupDir = path.resolve(process.cwd(), outputDir || 'backups');
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }

  const tables: Record<string, Array<Record<string, any>>> = {};
  const tableCounts: Record<string, number> = {};
  let totalRows = 0;

  await prisma.$transaction(async (tx) => {
    for (const spec of PRISMA_TO_FIRESTORE_MAPPINGS) {
      const delegate = (tx as any)[spec.prismaModel];
      if (!delegate || typeof delegate.findMany !== 'function') {
        throw new Error(`Prisma delegate missing for model: ${spec.prismaModel}`);
      }
  
      const rows = (await delegate.findMany()) as Array<Record<string, any>>;
      const serialized = rows.map((row) => serializeRecordForFirestore(row, spec));
      tables[spec.prismaModel] = serialized;
      tableCounts[spec.prismaModel] = serialized.length;
      totalRows += serialized.length;
    }
  }, { isolationLevel: 'RepeatableRead', timeout: 120000 });

  const payloadForHash = JSON.stringify({ tableCounts, tables });
  const checksumSha256 = crypto.createHash('sha256').update(payloadForHash).digest('hex');

  const manifest: PostgresBackupManifest = {
    createdAt: new Date().toISOString(),
    source: 'postgresql',
    modelsCount: PRISMA_TO_FIRESTORE_MAPPINGS.length,
    totalRows,
    tableCounts,
    checksumSha256,
    tables,
  };

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(backupDir, `pg-backup-${stamp}.json`);
  fs.writeFileSync(backupFile, JSON.stringify(manifest, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });

  return { backupFile, manifest };
}

async function main() {
  console.log('\n======================================================');
  console.log('💾 ORRICA EDGE POSTGRESQL READ-ONLY BACKUP');
  console.log('======================================================\n');

  try {
    const { backupFile, manifest } = await createPostgresBackup();
    console.log(`✅ Backup created cleanly: ${backupFile}`);
    console.log(`📊 Total models backed up: ${manifest.modelsCount}`);
    console.log(`📊 Total rows exported:    ${manifest.totalRows}`);
    console.log(`🔐 SHA-256 Checksum:       ${manifest.checksumSha256}\n`);
    console.table(manifest.tableCounts);
  } catch (err: any) {
    console.error('❌ PostgreSQL backup failed:', err?.message || err);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  void main();
}
