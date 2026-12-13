import { z } from 'zod';
import { DEFAULT_RUBRIC } from './config';

export const UNIVERSAL_QUESTION = 'Tell me about yourself and your hobbies.';
export const UNIVERSAL_CONSENT = 'voice-screening-universal-manual-v1';
export const universalEnabled = () => process.env.VOICE_SCREENING_UNIVERSAL_ENABLED === 'true';
export function normalizeIndianMobile(value: string): string | null {
  const digits = value.trim().replace(/[\s()+-]/g, '');
  const local = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) :
    digits.length === 11 && digits.startsWith('0') ? digits.slice(1) : digits;
  return /^[6-9]\d{9}$/.test(local) ? local : null;
}
export const publicInput = z.object({
  fullName: z.string().trim().min(2).max(100).refine(v => !/[\x00-\x1f\x7f]/.test(v)),
  phone: z.string().max(24).transform(normalizeIndianMobile).pipe(z.string()),
  location: z.string().trim().min(2).max(120).refine(v => !/[\x00-\x1f\x7f]/.test(v)),
  consent: z.literal(UNIVERSAL_CONSENT),
  submissionKey: z.string().uuid(),
}).strict();
export const manualAssessmentSchema = z.object({
  scores: z.object({
    fluency: z.number().int().min(0).max(DEFAULT_RUBRIC.fluency),
    grammar: z.number().int().min(0).max(DEFAULT_RUBRIC.grammar),
    intelligibility: z.number().int().min(0).max(DEFAULT_RUBRIC.intelligibility),
    vocabulary: z.number().int().min(0).max(DEFAULT_RUBRIC.vocabulary),
    sentenceFormation: z.number().int().min(0).max(DEFAULT_RUBRIC.sentenceFormation),
    clarity: z.number().int().min(0).max(DEFAULT_RUBRIC.clarity),
  }).strict(),
  strengths: z.string().trim().max(1500),
  improvements: z.string().trim().max(1500),
}).strict();
export const totalManualScore = (scores: z.infer<typeof manualAssessmentSchema>['scores']) =>
  Object.values(scores).reduce((sum, score) => sum + score, 0);
export const proficiency = (score: number | null | undefined) => score == null ? null :
  score >= 90 ? 'Excellent' : score >= 80 ? 'Very Good' : score >= 70 ? 'Good' : score >= 60 ? 'Average' : 'Needs Improvement';
