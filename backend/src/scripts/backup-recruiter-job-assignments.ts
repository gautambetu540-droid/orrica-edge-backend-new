import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import dotenv from 'dotenv';
import { prisma } from '../prisma/client';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

async function main() {
  try {
    const jobs = await prisma.job.findMany({
      select: { id: true, assignedRecruiters: { select: { id: true } } },
      orderBy: { id: 'asc' },
    });
    const assignments = jobs.flatMap(job =>
      job.assignedRecruiters.map(user => ({ jobId: job.id, recruiterId: user.id }))
    ).sort((a,b) => a.jobId.localeCompare(b.jobId) || a.recruiterId.localeCompare(b.recruiterId));
    const payload = { jobCount: jobs.length, assignmentCount: assignments.length, assignments };
    const checksumSha256 = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const dir = path.resolve(process.cwd(), 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'recruiter-job-assignments-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
    fs.writeFileSync(file, JSON.stringify({ createdAt: new Date().toISOString(), ...payload, checksumSha256 }, null, 2), { flag: 'wx', mode: 0o600 });
    console.log('Relationship snapshot exported:', { jobCount: jobs.length, assignmentCount: assignments.length, checksumSha256 });
  } finally {
    await prisma.$disconnect();
  }
}
main().catch(() => { console.error('Relationship backup failed'); process.exitCode = 1; });
