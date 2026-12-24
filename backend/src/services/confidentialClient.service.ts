import { prisma } from '../prisma/client';
import { isClientAdmin, isClientRecruiter, scopedJob } from '../utils/confidentialClient';
import { shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import type { AuthUserPayload } from '../middlewares/auth.middleware';

// Batch resolution is based on the application job, never a stale candidate client field.
export async function resolveApplicationClients<T extends Record<string, any>>(rows: T[], user?: AuthUserPayload): Promise<T[]> {
  const ids = [...new Set(rows.flatMap(row => {
    const applications = Array.isArray(row.applications) ? row.applications : row.job ? [row] : [];
    return applications.map((app: any) => String(app.job?.id || app.jobId || '')).filter(Boolean);
  }))];
  const canSee = isClientAdmin(user?.role) || isClientRecruiter(user?.role);
  const jobs = canSee && ids.length && !shouldReadFromFirestore('jobs') ? await prisma.job.findMany({
    where: { id: { in: ids }, ...(isClientRecruiter(user?.role) ? { assignedRecruiters: { some: { id: user!.userId } } } : {}) },
    select: { id: true, client: { select: { id: true, companyName: true } } },
  }) : [];
  const byId = new Map(jobs.map(job => [job.id, job.client]));
  function application(app: any) {
    if (!app.job) return app;
    const id = String(app.job.id || app.jobId || '');
    return { ...app, job: scopedJob({ ...app.job, client: byId.get(id) || null }, user?.role, byId.has(id)) };
  }
  return rows.map(row => {
    if (Array.isArray(row.applications)) {
      const result: Record<string, any> = { ...row, applications: row.applications.map(application) };
      if (!isClientAdmin(user?.role)) {
        delete result.client; delete result.clientId; delete result.clientName;
        if (Array.isArray(result.tags)) result.tags = result.tags.filter((tag: string) => !/^client(?:Id)?:/i.test(tag));
      }
      return result as T;
    }
    return application(row) as T;
  });
}
