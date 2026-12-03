import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PiRequest, RequestContext } from '../models/index.js';
import { defaultSettings } from '../settings.js';
import { ModelRequestError, failureMetadata, RequestFault } from '../models/errors.js';
import { summaryImages } from '../media/story-media.js';
import { researchStory } from './generation.js';
import { publishedStory, alreadyGenerated, saveGenerations, loadPreviousEvidence } from './generation-store.js';
import { readEditionPrimaries } from './research-edition.js';
import { researchEvidence } from './research.js';
import { publishedThread, rebaseFollowup } from './publication-thread.js';
import { generationClient } from './generation-model.js';
import { evidenceDocument, modelResult, secondId, storyId, storyInput } from './generation.test-helpers.js';

vi.mock('../media/story-media.js', () => ({ summaryImages: vi.fn(async () => []) }));

const mocks = vi.hoisted(() => ({ input: vi.fn(), generate: vi.fn() }));
vi.mock('./generation-store.js', () => ({
  publishedStory:vi.fn(async()=>null),
  loadStory: mocks.input, alreadyGenerated: vi.fn(), evidenceSnapshotHash: async () => 'evidence-signature',
  saveGenerations: vi.fn(), loadCurrentEvidence:async()=>[], loadPreviousEvidence:vi.fn(async()=>[]),
}));
vi.mock('./generation-model.js', async original => ({
  ...await original<typeof import('./generation-model.js')>(), generationClient: vi.fn(), recordGenerationFailure: vi.fn(),
}));
vi.mock('../db.js', () => ({ db: { query: vi.fn().mockResolvedValue({ rows: [] }) } }));
vi.mock('./publication-thread.js', () => ({ publishedThread: vi.fn(async () => []), rebaseFollowup: vi.fn(),
}));
vi.mock('./research-edition.js', async original => ({
  ...await original<typeof import('./research-edition.js')>(), readEditionPrimaries: vi.fn(),
}));
vi.mock('./research.js', async original => ({
  ...await original<typeof import('./research.js')>(), researchEvidence: vi.fn(async () => [evidenceDocument()]),
}));
const draft = { headline: 'Acme выпустила версию 2.0', summary: 'Исправлена ошибка безопасности.',
  source_urls: ['https://example.org/release'] };
const passed = { remarks: [] };
const failed = { remarks: ['Версия не подтверждена источниками'] };
const savedPassed = { supported: true, reason: '' };
const savedFailed = { supported: false, reason: 'Версия не подтверждена источниками' };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.input.mockResolvedValue(storyInput());
  vi.mocked(alreadyGenerated).mockResolvedValue(false);
  vi.mocked(generationClient).mockResolvedValue({
    generate: (request, context) => request.responseSchema?.name === 'source_origins'
      ? Promise.resolve(modelResult({ primary_urls: [] })) : mocks.generate(request, context),
  });
  mocks.generate.mockReset();
  vi.mocked(loadPreviousEvidence).mockResolvedValue([]);
  vi.mocked(readEditionPrimaries).mockImplementation(async () => [evidenceDocument(), ...await loadPreviousEvidence(storyId)]);
});

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('writes and reviews once, keeping all source material and links', async () => {
  const input = storyInput();
  const text = 'Подробный исходный текст. '.repeat(5000) + 'Конец материала';
  input.mentions[0]!.text = text;
  mocks.input.mockResolvedValue(input);
  mocks.generate.mockResolvedValueOnce(modelResult(draft)).mockResolvedValueOnce(modelResult(passed));
  await researchStory(storyId, defaultSettings);
  expect(mocks.generate).toHaveBeenCalledTimes(2);
  expect(mocks.generate.mock.calls[0]?.[0].prompt).toContain(text);
  expect(mocks.generate.mock.calls[0]?.[0].systemPrompt).toContain('НИКОГДА не называй их в тексте');
  const material=JSON.parse(mocks.generate.mock.calls[0]?.[0].prompt);
  expect(material.mentions[0]).not.toHaveProperty('source_name');
  expect(material).toHaveProperty('primary_sources');
  expect(mocks.generate.mock.calls[0]?.[1].operationId).toBe(`research:${storyId}:generate`);
  expect(mocks.generate.mock.calls[0]?.[1]).not.toHaveProperty('signal');
  expect(mocks.generate.mock.calls[1]?.[1].signal).toBeInstanceOf(AbortSignal);
  expect(mocks.generate.mock.calls[1]?.[1].operationId).toBe(`research:${storyId}:review`);
  expect(saveGenerations).toHaveBeenCalledWith([input], [expect.objectContaining({
    id: storyId, headline: draft.headline, summary: draft.summary, sourceUrls: draft.source_urls,
    review: savedPassed, evidenceSignature: 'evidence-signature',
  })], defaultSettings);
});

it('asks for a plain summary without the writer\'s own judgement', async () => {
  mocks.generate.mockResolvedValueOnce(modelResult(draft)).mockResolvedValueOnce(modelResult(passed));
  await researchStory(storyId, defaultSettings);
  const [write, review] = mocks.generate.mock.calls.map(call => call[0].systemPrompt as string);
  expect(write).toContain('Не добавляй собственных оценок, выводов и предостережений');
  expect(write).not.toContain('значение для читателя');
  expect(review).toContain('Считай ошибкой собственные оценки');
  expect(review).not.toContain('сохранение неопределённости');
});

it('lists relevant post links that research could not read', async () => {
  const input = storyInput();
  input.links = [{ url: 'https://news.example/unread', classification: 'relevant' },
    { url: 'https://news.example/maybe', classification: 'uncertain' }];
  mocks.input.mockResolvedValue(input);
  mocks.generate.mockResolvedValueOnce(modelResult(draft)).mockResolvedValueOnce(modelResult(passed));
  await researchStory(storyId, defaultSettings);
  expect(saveGenerations).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({
    secondarySourceUrls: ['https://news.example/unread'] })], defaultSettings);
});

it('requests only actual remarks and saves an empty reason when there are none', async () => {
  mocks.generate.mockResolvedValueOnce(modelResult(draft)).mockResolvedValueOnce(modelResult(passed));
  await researchStory(storyId,defaultSettings);
  const schema=mocks.generate.mock.calls[1]?.[0].responseSchema.schema;
  expect(schema).toHaveProperty('required',['remarks']);
  expect(schema).toHaveProperty(['properties','remarks','type'],'array');
  expect(saveGenerations).toHaveBeenCalledWith(expect.anything(),[expect.objectContaining({review:savedPassed})],defaultSettings);
});

it('omits unsupported URI format from the native schema without dropping other constraints', async () => {
  mocks.generate.mockResolvedValueOnce(modelResult(draft)).mockResolvedValueOnce(modelResult(passed));
  await researchStory(storyId, defaultSettings);
  const native = mocks.generate.mock.calls[0]?.[0].responseSchema.schema;
  expect(native).toHaveProperty(['properties', 'source_urls', 'items'], { type: 'string' });
  expect(native).not.toHaveProperty(['properties', 'source_urls', 'items', 'format']);
  expect(native).toHaveProperty(['properties', 'headline', 'pattern'], '[А-Яа-яЁё]');
  expect(native).toHaveProperty(['properties', 'summary', 'minLength'], 1);
  expect(native).toHaveProperty('additionalProperties', false);
  expect(native).toHaveProperty('required', ['headline', 'summary', 'source_urls']);
  expect(mocks.generate.mock.calls[0]?.[0].systemPrompt).toContain(JSON.stringify(native));
  expect(saveGenerations).toHaveBeenCalledOnce();
});

it.each(['ftp://example.org/release', 'javascript:alert(1)', 'not-a-url'])('still rejects invalid source URL %s locally', async url => {
  mocks.generate.mockResolvedValueOnce(modelResult({ ...draft, source_urls: [url] }));
  await expect(researchStory(storyId, defaultSettings)).rejects.toMatchObject({ metadata: { kind: 'invalid_output' } });
  expect(mocks.generate).toHaveBeenCalledOnce();
  expect(saveGenerations).not.toHaveBeenCalled();
});

it('saves a still-unsupported rewrite after exactly one rewrite and re-review', async () => {
  mocks.generate.mockResolvedValueOnce(modelResult(draft)).mockResolvedValueOnce(modelResult(failed))
    .mockResolvedValueOnce(modelResult({ ...draft, summary: 'Acme сообщила об обновлении.' }))
    .mockResolvedValueOnce(modelResult({ remarks: ['Версия не подтверждена\nисточниками'] }));
  await researchStory(storyId, defaultSettings);
  expect(mocks.generate).toHaveBeenCalledTimes(4);
  expect(saveGenerations).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({
    summary: 'Acme сообщила об обновлении.', review: savedFailed,
  })], defaultSettings);
});

it('rejects long output without silently clipping it or adding an unbounded repair call', async () => {
  mocks.generate.mockResolvedValueOnce(modelResult({ ...draft, summary: 'Подробности. '.repeat(500) }));
  await expect(researchStory(storyId, defaultSettings)).rejects.toMatchObject({ metadata: { kind: 'invalid_output' } });
  expect(saveGenerations).not.toHaveBeenCalled();
  expect(mocks.generate).toHaveBeenCalledOnce();
});

it('fails malformed output after one call without saving a notice', async () => {
  mocks.generate.mockResolvedValueOnce(modelResult('not JSON'));
  await expect(researchStory(storyId, defaultSettings)).rejects.toMatchObject({ metadata: { kind: 'invalid_output' } });
  expect(mocks.generate).toHaveBeenCalledOnce();
  expect(saveGenerations).not.toHaveBeenCalled();
});

it('leaves a Pi failure for the per-story retry instead of marking a notice as success', async () => {
  const error = new ModelRequestError(failureMetadata(new RequestFault('transient'), `research:${storyId}`, 'pi', 1, 0));
  mocks.generate.mockRejectedValueOnce(error);
  await expect(researchStory(storyId, defaultSettings)).rejects.toBe(error);
  expect(saveGenerations).not.toHaveBeenCalled();
  mocks.generate.mockResolvedValueOnce(modelResult(draft)).mockResolvedValueOnce(modelResult(passed));
  await researchStory(storyId, defaultSettings);
  expect(saveGenerations).toHaveBeenCalledOnce();
});

it.each(['review', 'rewrite', 're-review'] as const)('saves the last valid draft with a warning when %s fails', async phase => {
  const revised = { ...draft, summary: 'Acme сообщила об обновлении.' };
  const error = new ModelRequestError(failureMetadata(new RequestFault('transient'), `research:${storyId}:${phase}`, 'pi', 1, 0));
  mocks.generate.mockResolvedValueOnce(modelResult(draft));
  if (phase !== 'review') mocks.generate.mockResolvedValueOnce(modelResult(failed));
  if (phase === 're-review') mocks.generate.mockResolvedValueOnce(modelResult(revised));
  mocks.generate.mockRejectedValueOnce(error);
  await researchStory(storyId, defaultSettings);
  expect(saveGenerations).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({
    summary: phase === 're-review' ? revised.summary : draft.summary,
    review: { supported: false, reason: 'Проверка не завершена: сервис модели не вернул корректный ответ' },
  })], defaultSettings);
  expect(mocks.generate).toHaveBeenCalledTimes(phase === 'review' ? 2 : phase === 'rewrite' ? 3 : 4);
});

it.each(['review', 'rewrite', 're-review'] as const)('aborts a stalled optional %s at the slice timeout and saves the last valid draft', async phase => {
  vi.stubEnv('PROCESSING_SLICE_MS', '1000');
  const revised = { ...draft, summary: 'Acme сообщила об обновлении.' };
  mocks.generate.mockResolvedValueOnce(modelResult(draft));
  if (phase !== 'review') mocks.generate.mockResolvedValueOnce(modelResult(failed));
  if (phase === 're-review') mocks.generate.mockResolvedValueOnce(modelResult(revised));
  let aborted = false;
  mocks.generate.mockImplementationOnce((_request: PiRequest, context: RequestContext) => new Promise((_resolve, reject) => {
    const signal = context.signal;
    if (!signal) { reject(new Error('Missing optional deadline')); return; }
    signal.addEventListener('abort', () => {
      aborted = true;
      reject(new ModelRequestError(failureMetadata(new RequestFault('cancelled'), context.operationId, 'pi', 1, 1000)));
    }, { once: true });
  }));
  await researchStory(storyId, { ...defaultSettings, piTimeoutMs: 1_200_000 });
  expect(aborted).toBe(true);
  expect(mocks.generate.mock.calls[0]?.[1]).not.toHaveProperty('signal');
  for (const [, context] of mocks.generate.mock.calls.slice(1)) expect(context.signal).toBeInstanceOf(AbortSignal);
  expect(saveGenerations).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({
    summary: phase==='re-review' ? revised.summary : draft.summary,
    review: expect.objectContaining({ supported: false }),
  })], expect.anything());
  expect(mocks.generate).toHaveBeenCalledTimes(phase==='review' ? 2 : phase==='rewrite' ? 3 : 4);
});

it('saves a valid draft with a warning when review JSON is malformed', async () => {
  mocks.generate.mockResolvedValueOnce(modelResult(draft)).mockResolvedValueOnce(modelResult('not JSON'));
  await researchStory(storyId, defaultSettings);
  expect(saveGenerations).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({
    summary: draft.summary, review: expect.objectContaining({ supported: false }),
  })], defaultSettings);
  expect(mocks.generate).toHaveBeenCalledTimes(2);
});

it('does not swallow infrastructure errors after writing a draft', async () => {
  const error = new Error('Database unavailable');
  mocks.generate.mockResolvedValueOnce(modelResult(draft)).mockRejectedValueOnce(error);
  await expect(researchStory(storyId, defaultSettings)).rejects.toBe(error);
  expect(saveGenerations).not.toHaveBeenCalled();
});

it('regenerates a notice instead of retaining its text', async () => {
  const input = storyInput();
  input.story.headline = 'Материалы по новости'; input.story.summary = 'Краткий пересказ недоступен';
  input.story.researched = true;
  mocks.input.mockResolvedValue(input);
  mocks.generate.mockResolvedValueOnce(modelResult(draft)).mockResolvedValueOnce(modelResult(passed));
  await researchStory(storyId, defaultSettings);
  expect(saveGenerations).toHaveBeenCalledWith([input], [expect.objectContaining({ summary: draft.summary })], defaultSettings);
});

it('skips an already generated story without buying another review', async () => {
  vi.mocked(alreadyGenerated).mockResolvedValue(true);
  await researchStory(storyId, defaultSettings);
  expect(mocks.generate).not.toHaveBeenCalled();
});

const previous = { storyId:secondId,headline:'Предыдущий заголовок',details:'Старые сведения',
  destinationId:'-100123',messageId:'644',sources:[] };
it('writes a self-contained event summary from full current and ancestor sources, including repeated coverage', async () => {
  vi.mocked(publishedThread).mockResolvedValueOnce([previous, { ...previous, storyId:'55555555-5555-4555-8555-555555555555',details:'Продолжение' }]);
  const input = storyInput();
  const original = 'Полный исходный текст о выпуске. '.repeat(500) + 'Старые условия лицензии.';
  input.mentions.push({ ...input.mentions[0]!, id:'55555555-5555-4555-8555-555555555555', text: original });
  input.mentions.push({ id:'66666666-6666-4666-8666-666666666666', text:'Полный прежний отчёт с деталями.',
    source_name:'Автор', original_url:'https://author.org/report', access:'public', published_at:null,collected_at:null });
  mocks.input.mockResolvedValueOnce(input);
  const content = 'Полный прочитанный документ предшественника. '.repeat(500) + 'Старая цена 40 долларов.';
  vi.mocked(loadPreviousEvidence).mockResolvedValue([{ ...evidenceDocument(),
    id:'77777777-7777-4777-8777-777777777777', url:'https://author.org/release', canonical_url:null,
    role:'primary', relevance:'relevant', content }]);
  vi.mocked(generationClient).mockResolvedValue({ generate: (request, context) => request.responseSchema?.name === 'source_origins'
    ? Promise.resolve(modelResult({ primary_urls: ['https://example.org/release'] })) : mocks.generate(request, context) });
  const cumulative = { ...draft, summary:'Acme выпустила версию 2.0, цена 40 долларов. Исправлена ошибка безопасности.',
    source_urls:['https://author.org/release','https://author.org/report'] };
  mocks.generate.mockResolvedValueOnce(modelResult(cumulative)).mockResolvedValueOnce(modelResult(passed));
  expect(await researchStory(storyId,defaultSettings)).toBe('ready');
  const request=mocks.generate.mock.calls[0]?.[0];
  const material=JSON.parse(request.prompt);
  expect(material).not.toHaveProperty('previous_posts');
  expect(readEditionPrimaries).toHaveBeenCalledWith(input, ['https://author.org/release', 'https://example.org/release'], defaultSettings, expect.anything());
  expect(material.mentions).toContainEqual(expect.objectContaining({text:original}));
  expect(material.mentions).toContainEqual(expect.objectContaining({text:'Полный прежний отчёт с деталями.'}));
  expect(material).not.toHaveProperty('reports');
  expect(material.documents).toContainEqual(expect.objectContaining({content}));
  expect(request.systemPrompt).not.toContain('только новые сведения');
  expect(request.responseSchema.schema.required).toEqual(['headline','summary','source_urls']);
  expect(saveGenerations).toHaveBeenCalledWith([input], [expect.objectContaining({
    summary:cumulative.summary,sourceUrls:cumulative.source_urls,primarySourceUrls:['https://author.org/release','https://example.org/release'],
  })], defaultSettings);
  expect(vi.mocked(saveGenerations).mock.calls[0]?.[1]?.[0]).not.toHaveProperty('earlierSummary');
});

it('blocks private ancestor evidence before sending any text to the model', async () => {
  vi.mocked(loadPreviousEvidence).mockResolvedValueOnce([{ ...evidenceDocument(), access:'restricted' }]);
  await expect(researchStory(storyId,defaultSettings)).rejects.toMatchObject({metadata:{kind:'invalid_request'}});
  expect(mocks.generate).not.toHaveBeenCalled();
  expect(saveGenerations).not.toHaveBeenCalled();
});

it('reuses the newest summary when a cached follow-up rebases without new primaries', async () => {
  vi.mocked(rebaseFollowup).mockResolvedValueOnce(true);
  vi.mocked(alreadyGenerated).mockResolvedValue(true);
  vi.mocked(publishedThread).mockResolvedValueOnce([previous]);
  mocks.generate.mockResolvedValueOnce(modelResult(draft))
    .mockResolvedValueOnce(modelResult(passed));
  await researchStory(storyId,defaultSettings);
  expect(mocks.generate).not.toHaveBeenCalled();
  expect(saveGenerations).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({headline:previous.headline,summary:previous.details})],defaultSettings);
});

it('never regenerates a published story, even when forced', async () => {
  vi.mocked(publishedStory).mockResolvedValueOnce({storyId,headline:'Уже опубликовано',summary:'Сведения',destinationId:'-100123',messageId:'644'});
  await researchStory(storyId,defaultSettings,true);
  expect(mocks.generate).not.toHaveBeenCalled();
  expect(mocks.input).not.toHaveBeenCalled();
});


it('passes still-image attachments to writing, review and corrective calls', async () => {
  const images = [{ data: 'aW1hZ2U=', mimeType: 'image/png' }];
  vi.mocked(summaryImages).mockResolvedValueOnce(images);
  mocks.generate.mockResolvedValueOnce(modelResult(draft)).mockResolvedValueOnce(modelResult(failed))
    .mockResolvedValueOnce(modelResult(draft)).mockResolvedValueOnce(modelResult(passed));
  await researchStory(storyId, defaultSettings);
  expect(summaryImages).toHaveBeenCalledWith(storyId, defaultSettings);
  expect(mocks.generate.mock.calls[0]?.[0].systemPrompt).not.toContain('summary не более 500 символов');
  expect(mocks.generate.mock.calls[0]?.[0].systemPrompt).not.toContain('лимит подписи');
  expect(mocks.generate).toHaveBeenCalledTimes(4);
  for (const [request] of mocks.generate.mock.calls) expect(request.images).toEqual(images);
});

it('retains every prior source URL even when the writer omits them or the original rows were pruned', async () => {
  const sources = Array.from({ length: 5 }, (_, index) => ({ label:`Источник ${index}`, url:`https://old.example/${index}`,
    access:'public' as const, primary:false, classification:'relevant' as const }));
  const input = { ...storyInput(), previous_posts:[{ ...previous, sources:[...sources,
    {...sources[0]!,url:'https://t.me/c/123/8',previousPublication:true as const},
    {...sources[0]!,url:'https://t.me/c/123/9',relatedPublication:true as const},
    {...sources[0]!,url:'https://t.me/c/123/10',unverifiedPublication:true as const}],
    earlier:'Исходный механизм и условие, уже отсутствующие в базе исходников.' }] };
  mocks.input.mockResolvedValueOnce(input);
  mocks.generate.mockResolvedValueOnce(modelResult({ ...draft, source_urls:['https://invented.example/'] }))
    .mockResolvedValueOnce(modelResult(passed));
  await researchStory(storyId,defaultSettings);
  expect(publishedThread).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled();
  expect(researchEvidence).not.toHaveBeenCalled();
  expect(readEditionPrimaries).not.toHaveBeenCalled();
  expect(saveGenerations).toHaveBeenCalledWith([input],[expect.objectContaining({
    headline:previous.headline,summary:previous.details,
    sourceUrls:expect.arrayContaining([...sources.map(source => source.url), 'https://example.org/post']),
  })],defaultSettings);
});

it('enforces a 1000-character news body and a 180-character headline in the generation schema', async () => {
  mocks.generate.mockResolvedValueOnce(modelResult({ ...draft, summary: 'Я'.repeat(1000) }))
    .mockResolvedValueOnce(modelResult(passed));
  await researchStory(storyId, defaultSettings);
  const request = mocks.generate.mock.calls[0]?.[0];
  expect(request.responseSchema.schema.properties.summary.maxLength).toBe(1000);
  expect(request.responseSchema.schema.properties.headline.maxLength).toBe(180);
  expect(request.systemPrompt).toContain('600–900');
  expect(request.systemPrompt).toContain('строго не более 1000');
  expect(request.systemPrompt).not.toContain('Используй столько коротких абзацев, сколько нужно');
  expect(saveGenerations).toHaveBeenCalledOnce();
});

it.each(['summary', 'headline'] as const)('never saves an overlong %s or clips it into a partial sentence', async field => {
  mocks.generate.mockResolvedValueOnce(modelResult({ ...draft, [field]: 'Я'.repeat(field === 'summary' ? 1001 : 181) }));
  await expect(researchStory(storyId, defaultSettings)).rejects.toMatchObject({ metadata: { kind: 'invalid_output' } });
  expect(saveGenerations).not.toHaveBeenCalled();
});

it('uses the configured summary cap on both initial drafts and review rewrites', async () => {
  vi.stubEnv('NEWS_SUMMARY_MAX_CHARS', '500');
  mocks.generate.mockResolvedValueOnce(modelResult(draft)).mockResolvedValueOnce(modelResult(failed))
    .mockResolvedValueOnce(modelResult({ ...draft, summary: 'Я'.repeat(501) }));
  await researchStory(storyId, defaultSettings);
  for (const index of [0, 2]) {
    const request = mocks.generate.mock.calls[index]?.[0];
    expect(request.responseSchema.schema.properties.summary.maxLength).toBe(500);
    expect(request.systemPrompt).toContain('строго не более 500');
  }
  expect(saveGenerations).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({ summary: draft.summary })], defaultSettings);
});
