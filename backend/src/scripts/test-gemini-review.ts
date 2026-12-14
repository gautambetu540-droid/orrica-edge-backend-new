import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { VoiceScreening } from '@prisma/client';
import { assess } from '../services/voiceScreening/processing';
import { DEFAULT_RUBRIC, geminiReview } from '../services/voiceScreening/config';
import { UNIVERSAL_QUESTION } from '../services/voiceScreening/universal';

const answer = {
  outcome: 'scored', overallScore: 90, audioQuality: 'good', technical: null,
  scores: { fluency: 23, grammar: 18, intelligibility: 18, vocabulary: 13, sentenceFormation: 9, clarity: 9 },
  transcript: 'The customer will get an update on Friday. I will confirm the delivery window.',
  grammar: [], pronunciation: [], strengths: ['Clear delivery'], improvements: [],
  relevance: 'relevant', limitations: [], suggestedReview: 'human_review',
};
async function main() {
  Object.assign(process.env, {VOICE_SCREENING_AI_ENABLED:'true', VOICE_SCREENING_APPROVED_PROCESSOR:'gemini-paid',
    VOICE_SCREENING_GEMINI_PRIVACY_APPROVED:'false', GEMINI_API_KEY:'fixture', VOICE_SCREENING_GEMINI_REVIEW_KEY:'fixture'});
  assert.equal(geminiReview(), null);
  process.env.VOICE_SCREENING_GEMINI_PRIVACY_APPROVED='true';
  assert.equal(geminiReview(), null);
  process.env.VOICE_SCREENING_GEMINI_REVIEW_KEY='mock-review';
  const processor=geminiReview();
  assert(processor);
  const row={createdById:'PUBLIC', question:UNIVERSAL_QUESTION, consentedAt:new Date(), consentVersion:processor.consentVersion,
    rubric:DEFAULT_RUBRIC, driveId:'private-id', publicName:'NeverSend', publicPhone:'NeverSend', publicLocation:'NeverSend',
    mimeType:'audio/wav'} as unknown as VoiceScreening;
  let reads=0;
  const audio=async()=>{reads++;return readFileSync('fixtures/voice-screening-synthetic.wav');};
  await assert.rejects(assess({...row, consentVersion:'manual'},processor,audio));
  assert.equal(reads,0);
  const original=globalThis.fetch;
  let score=90;
  try {
    globalThis.fetch=async (url,init)=>{
      assert.equal(url,processor.url);
      assert.equal(new Headers(init?.headers).get('x-goog-api-key'),'mock-review');
      assert.doesNotMatch(String(init?.body),/NeverSend|private-id|mock-review/);
      return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify({...answer,overallScore:score})}]}}]});
    };
    assert.equal((await assess(row,processor,audio)).overallScore,90);
    score=99;
    await assert.rejects(assess(row,processor,audio));
    console.log('PASS: consent, key separation, payload, scoring and invalid sum');
  } finally {globalThis.fetch=original;}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
