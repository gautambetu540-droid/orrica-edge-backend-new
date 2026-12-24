// Client confidentiality boundary. Never serialize raw Job or Client rows to public callers.
export const PUBLIC_EMPLOYER = 'Orrica Edge';
export const isClientAdmin = (role?: string) => role === 'SUPER_ADMIN' || role === 'ADMIN';
export const isClientRecruiter = (role?: string) => role === 'RECRUITER' || role === 'FREELANCE_RECRUITER';
export const canViewJobClient = (role?: string, assigned = false) =>
  isClientAdmin(role) || (isClientRecruiter(role) && assigned);

const publicFields = [
  'id','jobCode','title','slug','department','category','location','workMode','employmentType',
  'minimumEnglish','experienceMin','experienceMax','salaryMin','salaryMax','salaryText','vacancies',
  'skills','languages','hiringProcess','faqs','contentHtml','descriptionHtml','description',
  'eligibilityCriteria','requirements','applicationQuestions','status','views','publishedAt',
  'closingDate','createdAt','updatedAt','metaTitle','metaDescription','processName','appliedCount',
] as const;

export function publicJob(row: Record<string, any>): Record<string, any> {
  const result: Record<string, any> = {};
  for (const key of publicFields) if (row[key] !== undefined) result[key] = row[key];
  // Legacy hiring-process objects contain private walk-in session metadata.
  const steps = Array.isArray(row.hiringProcess) ? row.hiringProcess : row.hiringProcess?.steps;
  result.hiringProcess = Array.isArray(steps) ? steps.filter((s: any) => s && typeof s.title === 'string').map((s: any) => ({ title: s.title, description: typeof s.description === 'string' ? s.description : '' })) : [];
  result.faqs = Array.isArray(row.faqs) ? row.faqs.filter((f: any) => f && typeof f.question === 'string').map((f: any) => ({ question: f.question, answer: typeof f.answer === 'string' ? f.answer : '' })) : [];
  // Questions are public prompts, not arbitrary nested records.
  if (result.applicationQuestions !== undefined) delete result.applicationQuestions;
  return { ...result, publicEmployerName: PUBLIC_EMPLOYER, client: { companyName: PUBLIC_EMPLOYER } };
}

export function scopedJob(row: Record<string, any>, role?: string, assigned = false): Record<string, any> {
  const result = publicJob(row);
  if (!canViewJobClient(role, assigned)) return result;
  const client = row.client;
  // Historic agency placeholder is not a verified corporate client.
  const confirmed = client && !/^orrica edge(?: llp)?$/i.test(String(client.companyName).trim());
  return {
    ...result,
    hiringProcess: row.hiringProcess ?? result.hiringProcess,
    applicationQuestions: row.applicationQuestions,
    clientId: confirmed ? client.id : null,
    client: confirmed ? { id: client.id, companyName: client.companyName } : null,
    actualClientName: confirmed ? client.companyName : null,
  };
}
