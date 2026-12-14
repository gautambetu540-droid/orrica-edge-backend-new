import { z } from 'zod';
import { createHash, randomBytes } from 'node:crypto';

export const CONSENT_VERSION = 'voice-screening-v1';
export const AI_CONSENT_VERSION = 'voice-screening-v1-approved-analysis';
export const DEFAULT_RUBRIC = {
  fluency: 25, grammar: 20, intelligibility: 20, vocabulary: 15, sentenceFormation: 10, clarity: 10,
};
export const rubricSchema = z.object({
  fluency: z.number().int().min(1).max(95),
  grammar: z.number().int().min(1).max(95),
  intelligibility: z.number().int().min(1).max(95),
  vocabulary: z.number().int().min(1).max(95),
  sentenceFormation: z.number().int().min(1).max(95),
  clarity: z.number().int().min(1).max(95),
}).strict().refine((rubric) => Object.values(rubric).reduce((sum, value) => sum + value, 0) === 100);

const profile = (name: string, question: string, technicalPrompt?: string) => ({
  id: name.toLowerCase().replace(/[^a-z]+/g, '-'), name, question, technicalPrompt, seconds: 60,
  rubric: DEFAULT_RUBRIC, minimumScore: null,
});

export const DEFAULT_PROFILES = [
  profile('Domestic BPO', 'How would you help a customer who has called twice about the same problem?'),
  profile('International Voice Process', 'Explain how you would confirm an overseas customer’s concern and agree on the next step.'),
  profile('International Non-Voice Process', 'Describe how you would reply to a customer asking for an update on a delayed order.'),
  profile('Blended Process', 'How would you handle a customer issue first raised in chat and then discussed by phone?'),
  profile('Customer Support', 'Tell us how you would handle a customer request when the solution is unclear.'),
  profile('Travel Process', 'How would you explain the options available to a traveller who needs to change a booking?'),
  profile('Sales Process', 'How would you learn what a potential customer needs before recommending a product?'),
  profile('Payroll Coordinator', 'Explain how you would communicate a pay discrepancy to an employee.',
    'Separately explain which records and statutory deductions you would verify before closing Indian payroll.'),
  profile('General Screening', 'Describe a time you had to explain a process clearly to someone unfamiliar with it.'),
];

export const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const inviteToken = () => randomBytes(32).toString('base64url');
export const validToken = (token: string) => /^[A-Za-z0-9_-]{43}$/.test(token);

function setting(name: string, fallback: number, min: number, max: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
  return value;
}

export const voiceEnabled = () => process.env.VOICE_SCREENING_ENABLED === 'true' &&
  (process.env.NODE_ENV !== 'production' || (process.env.JWT_ACCESS_SECRET?.length || 0) >= 32) &&
  (process.env.DATA_STORE_MODE || 'postgres').trim().toLowerCase() === 'postgres';

// Separate credentials: never fall back to the unpaid diagnostic key.
export function geminiReview() {
  const bearer = process.env.VOICE_SCREENING_GEMINI_REVIEW_KEY?.trim();
  if (process.env.VOICE_SCREENING_AI_ENABLED !== 'true' ||
      process.env.VOICE_SCREENING_APPROVED_PROCESSOR !== 'gemini-paid' ||
      process.env.VOICE_SCREENING_GEMINI_PRIVACY_APPROVED !== 'true' ||
      !bearer || bearer === process.env.GEMINI_API_KEY?.trim()) return null;
  const model = 'gemini-3.5-flash-lite';
  return { gemini: true as const, serviceName: 'Google Gemini', bearer,
    consentVersion: 'universal-gemini-adult-optin-v1-' + model,
    url: 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent' };
}

export function voiceProcessor() {
  if (process.env.VOICE_SCREENING_APPROVED_PROCESSOR === 'gemini-paid') return null;
  if (process.env.VOICE_SCREENING_AI_ENABLED !== 'true') return null;
  const serviceName = process.env.VOICE_SCREENING_APPROVED_PROCESSOR?.trim();
  const bearer = process.env.VOICE_SCREENING_AI_TOKEN?.trim();
  const url = URL.canParse(process.env.VOICE_SCREENING_AI_ENDPOINT || '')
    ? new URL(process.env.VOICE_SCREENING_AI_ENDPOINT!) : null;
  if (!serviceName || !bearer || !url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      /(?:^|\.)(?:googleapis\.com|google\.com|gemini\.google\.com)$/i.test(url.hostname)) {
    return null;
  }
  const consentVersion = `${AI_CONSENT_VERSION}-${hash(JSON.stringify([serviceName, url.href])).slice(0, 24)}`;
  return { serviceName, bearer, url: url.href, consentVersion };
}

export const voiceLimits = () => ({
  maxSeconds: setting('VOICE_SCREENING_MAX_DURATION', 180, 30, 180),
  maxBytes: setting('VOICE_SCREENING_MAX_FILE_SIZE', 6 * 1024 * 1024, 256 * 1024, 10 * 1024 * 1024),
  retentionDays: setting('VOICE_SCREENING_RETENTION_DAYS', 30, 1, 90),
});

export function publicScreeningOrigin() {
  const configured = new URL(process.env.VOICE_SCREENING_PUBLIC_ORIGIN || 'https://www.orricaedge.com');
  if (configured.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && configured.hostname === 'localhost')) {
    throw new Error('Screening links require HTTPS');
  }
  return configured.origin;
}
