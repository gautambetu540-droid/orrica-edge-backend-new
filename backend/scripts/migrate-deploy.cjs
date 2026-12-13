// Prisma migrations need a session connection for advisory locking.
// Keep the pooled runtime DATABASE_URL unchanged.
const { spawnSync } = require('node:child_process');

function migrationUrl(raw) {
  if (!raw) return raw;
  const url = new URL(raw);
  if (/^-?ep-[a-z0-9-]+-pooler\.[a-z0-9.-]+\.neon\.tech$/i.test(url.hostname)) {
    url.hostname = url.hostname.replace(/-pooler\./i, '.');
    url.searchParams.delete('pgbouncer');
    return url.toString();
  }
  return raw;
}

if (require.main === module) {
  try {
    const env = { ...process.env };
    if (env.DATABASE_URL) env.DATABASE_URL = migrationUrl(env.DATABASE_URL);
    const result = spawnSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], { env, stdio: 'inherit' });
    if (result.error) console.error('Prisma migration process could not start.');
    process.exitCode = result.status ?? 1;
  } catch {
    console.error('Could not configure the migration connection.');
    process.exitCode = 1;
  }
}

module.exports = { migrationUrl };
