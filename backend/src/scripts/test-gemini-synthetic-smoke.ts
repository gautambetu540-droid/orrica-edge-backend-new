import assert from 'node:assert/strict';
import { GEMINI_SMOKE_MODEL, runGeminiSyntheticSmoke } from '../services/voiceScreening/geminiSmoke';

const answer = {
  outcome: 'scored', overallScore: 90, audioQuality: 'good', technical: null,
  scores: { fluency: 23, grammar: 18, intelligibility: 18, vocabulary: 13, sentenceFormation: 9, clarity: 9 },
  transcript: 'The customer will get an update on Friday. I will confirm the delivery window.',
  grammar: [], pronunciation: [], strengths: ['Clear delivery'], improvements: [],
  relevance: 'relevant', limitations: [], suggestedReview: 'human_review',
};

async function main() {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      assert.equal(url, `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_SMOKE_MODEL}:generateContent`);
      assert.equal(new Headers(init?.headers).get('x-goog-api-key'), 'synthetic-test-key');
      const body = JSON.parse(String(init?.body));
      const audio = body.contents[0].parts[1].inlineData;
      assert.equal(audio.mimeType, 'audio/wav');
      assert.equal(Buffer.from(audio.data, 'base64').subarray(0, 4).toString(), 'RIFF');
      assert.equal(body.generationConfig.responseJsonSchema.additionalProperties, false);
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(answer) }] } }] });
    };
    const success = await runGeminiSyntheticSmoke('synthetic-test-key');
    assert.equal(success.ok, true);
    assert.equal(success.transcriptVerified, true);
    globalThis.fetch = async () => Response.json({ ignored: 'provider response detail' }, { status: 429 });
    assert.deepEqual(await runGeminiSyntheticSmoke('synthetic-test-key'), { ok: false, code: 'GEMINI_HTTP_ERROR', providerStatus: 429 });
    globalThis.fetch = async () => Response.json({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ ...answer, overallScore: 2 }) }] } }],
    });
    assert.deepEqual(await runGeminiSyntheticSmoke('synthetic-test-key'), { ok: false, code: 'GEMINI_INVALID_ASSESSMENT' });
  } finally {
    globalThis.fetch = original;
  }
  console.log('Gemini synthetic request, response validation and quota error contract passed with mocked transport');
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
