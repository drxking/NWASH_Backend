import test from 'node:test';
import assert from 'node:assert/strict';
import { createAiClient, analyzeIssue, AnalysisError, fieldNames } from '../src/ai.js';
import { loadConfig } from '../src/config.js';

const config = loadConfig({ DATABASE_URL: 'postgresql://unused/test', JWT_SECRET: 'a'.repeat(32), AI_ENABLED: 'true', OPENAI_API_KEY: 'test-key' });
const photo = { tapCondition: { status: 'poor' }, sanitaryCondition: { status: 'fair' } };
const emptyFields = () => Object.fromEntries(fieldNames.map(name => [name, null]));
const summary = { descriptionSummary: 'Reporter describes a broken handle.', audioSummary: 'Speaker reports irregular supply.', fields: emptyFields() };
const attachments = [{ id: 'p', kind: 'photo', storageKey: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 5 }, { id: 'a', kind: 'audio', storageKey: 'a.m4a', mimeType: 'audio/mp4', sizeBytes: 10 }];
const storage = { exists: async () => true, pathFor: key => key };
const envelope = value => ({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(value) }] }] });
const fixture = name => new URL(`./fixtures/${name}`, import.meta.url).pathname;

test('AI configuration is opt-in and validates credentials and retry settings', () => {
  const base = { DATABASE_URL: 'postgresql://unused/test', JWT_SECRET: 'a'.repeat(32) };
  assert.equal(loadConfig(base).aiEnabled, false);
  assert.equal(loadConfig(base).aiModel, 'gpt-5-nano');
  assert.throws(() => loadConfig({ ...base, AI_ENABLED: 'yes' }), /AI_ENABLED/);
  assert.throws(() => loadConfig({ ...base, AI_ENABLED: 'true' }), /OPENAI_API_KEY/);
  assert.throws(() => loadConfig({ ...base, AI_MAX_ATTEMPTS: '0' }), /AI_MAX_ATTEMPTS/);
});

test('photos and independent short summaries retain source identity', async () => {
  let evidence;
  const progress = [];
  const client = { photo: async () => photo, transcribe: async () => 'Supply comes once a week.', summarize: async value => { evidence = value; return { ...summary }; } };
  const result = await analyzeIssue({ description: 'Broken handle', attachments }, storage, client, config, async value => progress.push(structuredClone(value)));
  assert.equal(result.descriptionSummary, summary.descriptionSummary);
  assert.equal(result.audioSummary, summary.audioSummary);
  assert.equal(result.photos[0].attachmentId, 'p');
  assert.equal(evidence.description, 'Broken handle');
  assert.equal(evidence.transcripts[0].text, 'Supply comes once a week.');
  assert.equal('photos' in evidence, false);
  assert.equal('coordinates' in evidence, false);
  assert.equal(progress.length, 2);
  assert.equal(result.photos[0].tapCondition.status, 'poor');
  assert.equal(result.fields.tapCondition, 'poor');
  assert.equal(result.fields.sanitaryCondition, 'fair');
  assert.equal(result.fields.tapNumber, null);
  assert.equal('number' in result.fields, false);
  assert.equal('dataYear' in result.fields, false);
  assert.equal('addedDate' in result.fields, false);
  assert.equal(result.coordinates, null);
});

test('explicit report fields, device coordinates and photo priority resolve independently', async () => {
  const client = {
    photo: async () => ({ tapCondition: { status: 'unknown' }, sanitaryCondition: { status: 'good' } }),
    transcribe: async () => 'The tap is fair and serves two households.',
    summarize: async () => ({ ...summary, fields: { ...emptyFields(), tapNumber: '7', tapCondition: 'fair', sanitaryCondition: 'poor', householdsServed: '2' } }),
  };
  const issue = { description: 'Tap 7. Coordinates 1, 2.', locationStatus: 'captured', latitude: 27.7, longitude: 85.3, attachments };
  const result = await analyzeIssue(issue, storage, client, config);
  assert.equal(result.fields.tapNumber, '7');
  assert.equal(result.fields.householdsServed, '2');
  assert.equal(result.fields.tapCondition, 'fair');
  assert.equal(result.fields.sanitaryCondition, 'good');
  assert.deepEqual(result.coordinates, { latitude: 27.7, longitude: 85.3 });
  assert.equal(result.fields.wardNumber, null);
});

test('photo-only evidence leaves report fields missing', async () => {
  const result = await analyzeIssue({ description: '', locationStatus: 'none', attachments: [attachments[0]] }, storage, {
    photo: async () => photo,
    summarize: async () => { throw new Error('No report to extract'); },
  }, config);
  assert.equal(result.fields.tapCondition, 'poor');
  assert.equal(result.fields.tapNumber, null);
  assert.equal(result.descriptionSummary, null);
});

test('missing sources remain null and permanent attachment failures produce partial evidence', async () => {
  const client = { photo: async () => photo, transcribe: async () => { throw new AnalysisError('AUDIO_TOO_LARGE_FOR_TRANSCRIPTION'); }, summarize: async () => ({ ...summary }) };
  const result = await analyzeIssue({ description: '', attachments }, storage, client, config);
  assert.equal(result.descriptionSummary, null);
  assert.equal(result.audioSummary, null);
  assert.deepEqual(result.errors, [{ attachmentId: 'a', code: 'AUDIO_TOO_LARGE_FOR_TRANSCRIPTION' }]);
  assert.equal(result.photos.length, 1);
});

test('provider failures retry; successful evidence is reused on recovery', async () => {
  const client = { photo: async () => { throw new Error('Cached photo should not be reprocessed'); }, transcribe: async () => 'Weekly supply', summarize: async () => ({ ...summary }) };
  const analysisResult = { schemaVersion: 2, model: config.aiModel, transcriptionModel: config.aiTranscriptionModel, photos: [{ attachmentId: 'p', ...photo }], transcripts: [] };
  const result = await analyzeIssue({ description: 'Broken handle', attachments, analysisResult }, storage, client, config);
  assert.equal(result.photos.length, 1);
  const failed = { ...client, transcribe: async () => { throw new AnalysisError('AI_HTTP_429', true); } };
  await assert.rejects(analyzeIssue({ description: '', attachments, analysisResult }, storage, failed, config), { code: 'AI_HTTP_429', retryable: true });
});

test('vision REST request uses private base64 input, schema and safe instructions', async () => {
  let body;
  const client = createAiClient(config, { fetchImpl: async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    body = JSON.parse(options.body);
    return Response.json(envelope(photo));
  } });
  const result = await client.photo(attachments[0], fixture('photo.jpg'));
  assert.equal(body.store, false);
  assert.equal(body.text.format.strict, true);
  assert.equal(body.model, 'gpt-5-nano');
  assert.deepEqual(body.reasoning, { effort: 'low' });
  assert.equal(body.max_output_tokens, 12000);
  assert.match(body.input[0].content[1].image_url, /^data:image\/jpeg;base64,/);
  assert.ok(Buffer.from(body.input[0].content[1].image_url.split(',')[1], 'base64').length <= 300 * 1024);
  assert.match(body.instructions, /untrusted evidence/);
  assert.equal(result.tapCondition.status, 'poor');
});

test('report extraction schema requires every field and rejects missing keys', async () => {
  const client = createAiClient(config, { fetchImpl: async () => Response.json(envelope(summary)) });
  assert.deepEqual((await client.summarize({ description: 'Tap 1', transcripts: [] })).fields, emptyFields());
  const invalid = createAiClient(config, { fetchImpl: async () => Response.json(envelope({ ...summary, fields: { tapNumber: '1' } })) });
  await assert.rejects(invalid.summarize({ description: 'Tap 1' }), { code: 'AI_INVALID_RESPONSE' });
});

test('refusals, invalid output and incomplete responses never count as success', async () => {
  for (const response of [envelope({ bad: true }), { status: 'incomplete', output: [] }, { status: 'completed', output: [{ content: [{ type: 'refusal' }] }] }]) {
    const client = createAiClient(config, { fetchImpl: async () => Response.json(response) });
    await assert.rejects(client.summarize({ description: '' }), AnalysisError);
  }
  const client = createAiClient(config, { fetchImpl: async () => new Response('secret provider error', { status: 401 }) });
  await assert.rejects(client.summarize({}), { message: 'AI_HTTP_401', retryable: false });
});

test('M4A transcription keeps original language and enforces provider byte limit', async () => {
  const client = createAiClient(config, { fetchImpl: async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
    assert.equal(options.body.get('model'), config.aiTranscriptionModel);
    assert.equal(options.body.get('file').name, 'a.m4a');
    assert.equal(options.body.has('language'), false);
    return Response.json({ text: 'यहाँ पानी आउँदैन।' });
  } });
  assert.equal(await client.transcribe(attachments[1], fixture('voice.m4a')), 'यहाँ पानी आउँदैन।');
  await assert.rejects(client.transcribe({ ...attachments[1], sizeBytes: 10 * 1024 * 1024 + 1 }, 'unused'), { code: 'AUDIO_TOO_LARGE_FOR_TRANSCRIPTION' });
});
