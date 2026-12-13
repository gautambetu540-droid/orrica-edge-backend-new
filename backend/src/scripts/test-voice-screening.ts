import assert from 'node:assert/strict';
import { identifyAudio } from '../services/voiceScreening/audio';
import { assessmentSchema } from '../services/voiceScreening/assessment';

// Streaming WebM containers may have unbounded segments and clusters. Their
// cluster boundaries are still discoverable from the EBML element headers.
const liveWebm = Buffer.from([
  '1a45dfa39f4286810142f7810142f2810442f381084282847765626d4287810442858102',
  '1853806701ffffffffffffff',
  '1549a966872ad7b1830f4240',
  '1654ae6b90ae8e838102d781018686415f4f505553',
  '1f43b67501ffffffffffffffe78100a38c81000080fb03fffefffefffe',
  '1f43b67501ffffffffffffffe7820258a38c81000080fb03fffefffefffe',
].join(''), 'hex');
assert.deepEqual(identifyAudio(liveWebm), { mime: 'audio/webm', extension: 'webm', seconds: 0.6 });
assert.equal(identifyAudio(liveWebm.subarray(0, liveWebm.length - 1)), null);
const video = Buffer.from(liveWebm);
video[video.indexOf(Buffer.from('838102', 'hex')) + 2] = 1;
assert.equal(identifyAudio(video), null);

const inconclusive = {
  outcome: 'inconclusive', overallScore: null, scores: null, audioQuality: 'insufficient', transcript: '',
  grammar: [], pronunciation: [], strengths: [], improvements: [], relevance: 'unknown',
  limitations: ['Test recording is silent'], technical: null, suggestedReview: 'request_new_recording',
};
assert.equal(assessmentSchema().safeParse(inconclusive).success, true);
assert.equal(assessmentSchema().safeParse({ ...inconclusive, overallScore: 0 }).success, false);
assert.equal(assessmentSchema().safeParse({ ...inconclusive, personality: 'invented' }).success, false);
console.log('Voice screening audio and assessment tests passed');
