import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { RequestHandler } from 'express';
import { assessmentSchema, ASSESSMENT_INSTRUCTIONS } from './assessment';
import { DEFAULT_RUBRIC, hash } from './config';

export const GEMINI_SMOKE_MODEL = 'gemini-3.5-flash-lite';
const enumOf = (...values: string[]) => ({ type: 'string', enum: values });
const textArray = { type: 'array', items: { type: 'string' }, maxItems: 20 };
const nullableScore = { type: ['integer', 'null'], minimum: 0, maximum: 100 };
const object = (properties: Record<string, unknown>, nullable = false) => ({
  type: nullable ? ['object', 'null'] : 'object',
  properties, required: Object.keys(properties), additionalProperties: false,
});
export const geminiResponseSchema = object({
  outcome: enumOf('scored', 'inconclusive'),
  overallScore: nullableScore,
  scores: object(Object.fromEntries(Object.entries(DEFAULT_RUBRIC).map(([name, maximum]) =>
    [name, { type: 'integer', minimum: 0, maximum }],
  )), true),
  audioQuality: enumOf('good', 'adequate', 'insufficient'),
  transcript: { type: 'string' },
  grammar: { type: 'array', items: object({ original: { type: 'string' }, correction: { type: 'string' } }), maxItems: 20 },
  pronunciation: textArray,
  strengths: textArray,
  improvements: textArray,
  relevance: enumOf('relevant', 'partial', 'off_topic', 'unknown'),
  limitations: textArray,
  technical: object({ score: nullableScore, feedback: { type: 'string' } }, true),
  suggestedReview: enumOf('human_review', 'request_new_recording'),
});

export async function runGeminiSyntheticSmoke(apiKey: string) {
  try {
    // This fixture is computer-generated speech. The diagnostic never reads
    // candidate, database, Drive or request audio.
    const audio = await readFile(resolve(__dirname, '../../../fixtures/voice-screening-synthetic.wav'));
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_SMOKE_MODEL}:generateContent`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25_000),
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: ASSESSMENT_INSTRUCTIONS }] },
        contents: [{ role: 'user', parts: [
          { text: 'Question: Describe how you would update a customer about a delayed order. Evaluate the attached synthetic response. Return technical as null. Use the exact words you hear for the transcript.' },
          { inlineData: { mimeType: 'audio/wav', data: audio.toString('base64') } },
        ] }],
        generationConfig: { responseMimeType: 'application/json', responseJsonSchema: geminiResponseSchema, maxOutputTokens: 3072 },
      }),
    });
    if (!response.ok) return { ok: false, code: 'GEMINI_HTTP_ERROR', providerStatus: response.status };
    const body = await response.json() as {
      candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    const candidate = body.candidates?.[0];
    const raw = candidate?.content?.parts?.filter(part => !part.thought).map(part => part.text || '').join('');
    if (!raw || raw.length > 30_000 || candidate?.finishReason !== 'STOP') return { ok: false, code: 'GEMINI_INCOMPLETE' };
    let decoded: unknown;
    try { decoded = JSON.parse(raw); } catch { return { ok: false, code: 'GEMINI_INVALID_JSON' }; }
    const result = assessmentSchema().safeParse(decoded);
    if (!result.success || result.data.technical !== null) return { ok: false, code: 'GEMINI_INVALID_ASSESSMENT' };
    const transcriptVerified = /friday/i.test(result.data.transcript) && /delivery window/i.test(result.data.transcript);
    if (!transcriptVerified || result.data.outcome !== 'scored') return { ok: false, code: 'GEMINI_SYNTHETIC_SPEECH_MISMATCH' };
    return { ok: true, model: GEMINI_SMOKE_MODEL, score: result.data.overallScore, transcriptVerified,
      inputTokens: body.usageMetadata?.promptTokenCount, outputTokens: body.usageMetadata?.candidatesTokenCount };
  } catch {
    return { ok: false, code: 'GEMINI_DIAGNOSTIC_UNAVAILABLE' };
  }
}

let smoke: ReturnType<typeof runGeminiSyntheticSmoke> | undefined;
export const geminiSmokeHandler: RequestHandler = (req, res, next) => {
  const { RENDER, RENDER_SERVICE_ID, RENDER_GIT_BRANCH, VOICE_SCREENING_QA_SERVICE_ID,
    VOICE_SCREENING_GEMINI_SMOKE_APPROVED, VOICE_SCREENING_WORKER_SECRET, GEMINI_API_KEY } = process.env;
  res.set('Cache-Control', 'private, no-store');
  if (RENDER !== 'true' || !RENDER_SERVICE_ID || RENDER_SERVICE_ID !== VOICE_SCREENING_QA_SERVICE_ID ||
      RENDER_GIT_BRANCH !== 'feature/voice-screening' || VOICE_SCREENING_GEMINI_SMOKE_APPROVED !== 'true') {
    res.sendStatus(404);
    return;
  }
  const provided = req.get('authorization')?.match(/^Bearer (.+)$/)?.[1] || '';
  if (!VOICE_SCREENING_WORKER_SECRET || VOICE_SCREENING_WORKER_SECRET.length < 32 ||
      !timingSafeEqual(Buffer.from(hash(VOICE_SCREENING_WORKER_SECRET)), Buffer.from(hash(provided)))) {
    res.sendStatus(401);
    return;
  }
  if (!GEMINI_API_KEY?.trim()) { res.status(503).json({ ok: false, code: 'GEMINI_KEY_UNAVAILABLE' }); return; }
  smoke ||= runGeminiSyntheticSmoke(GEMINI_API_KEY.trim());
  void smoke.then(result => res.status(result.ok ? 200 : 502).json(result)).catch(next);
};
