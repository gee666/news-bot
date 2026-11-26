# Model adapters

Import from `src/models/index.ts`. Node 24 is required. Pi dependencies track `latest`; the npm lockfile records validated versions. The [Pi updater](../../docs/pi-updates.md) checks SDK compatibility before accepting updates. Direct dependencies used here are `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `undici` 7, `zod` 4 and `@huggingface/tokenizers@0.2.0`. The tokenizer and packaged public metadata support the [shared JEV context guard](jev-context.md).

## Host integration

Every client config requires `recordFailure: (failure: ModelFailure) => Promise<void>`. Commit the failure to the stage or test record in PostgreSQL. Adapters await that write before throwing `ModelRequestError`, whose `metadata` is safe to store and show. Storage failures are reported separately and do not replace provider retry metadata. Do not log arbitrary provider errors or authentication runtime objects. Usage writes use a private recoverable outbox on database failure; replay never dispatches inference. See ../usage/README.md.

Every inference method takes `RequestContext`:
```ts
interface RequestContext {
  operationId: string; // Stable stage/test record ID, not source text.
  attempt?: number;   // Starts at 1. Restore/increment from the saved record.
  stage?: string;     // Optional stable task label for calls without a database stage.
  signal?: AbortSignal;
}
```

News-source origin classification is separate from factual verification: an original tweet or report can be primary without proving personal experimental involvement, and unreadable origin links remain references. Summary prompts prohibit attribution to secondary relays.

There are no immediate automatic retries. The processing loop resumes queued work at its saved retry time. JEV and embedding connection/server failures, missing models, timeouts and throttling do not exhaust the pipeline failure budget. Requests share an endpoint/model cooldown across client instances, checked after acquiring the inference gate. Failed probes back off from five seconds to five minutes, respect later provider deadlines, and reset after success. Cooldowns are process-local; queued work and retry deadlines persist in PostgreSQL across restarts. Authentication, invalid requests and context errors still require correction. Pi failures and settings-page operation retries retain the configured `requestMaxAttempts` limit. Invalid output retains the bounded pipeline retry budget. Timeouts and recognized interrupted Pi streams with unknown outcomes wait at least five minutes before a later retry. Deadline duration starts after acquiring the shared `inferenceLimiter`, not while waiting locally. The same gate covers generation and settings-page test calls from every client instance.

HTTP clients use a 10-second connection deadline and separate total/idle request deadlines. JEV defaults to 20 minutes and rejects settings below its documented minimum. Ollama defaults to 10 minutes. Pi defaults to five minutes, configurable through `piTimeoutMs`. Migration 194 shortens only the former twenty-minute default for automatic work; custom deadlines and manual batch snapshots remain unchanged. Pipeline coherence, representative selection, news eligibility and interest judgments fall back to Pi on JEV context-limit errors, using the same criteria and full input. Pi receipts retain their actual model key; no calibrated JEV probabilities are claimed. Close replaced HTTP clients with `close()`.

## Exports

```ts
openPiRuntime(authPath: string): Promise<PiRuntime>
CODEX_PROVIDER = "openai-codex"
CODEX_MODEL = "gpt-6-luna"

new PiGenerator(config: PiConfig)
  generate(request: PiRequest, context: RequestContext): Promise<PiResult>
  test(context: RequestContext): Promise<PiResult>

interface PiRequest {
  systemPrompt: string;
  prompt: string;
  responseSchema?: { name: string; schema: Record<string, unknown> };
  images?: readonly { data: string; mimeType: string }[]; // Raw base64, not data URLs.
}
interface PiConfig {
  runtime: PiRuntime;
  recordFailure: FailureRecorder;
  provider?: string; // V1 accepts only openai-codex OAuth.
  model?: string;    // Defaults to gpt-6-luna. No fallback substitution.
  timeoutMs?: number;
  requestMaxAttempts?: number; // Defaults to 3, including throttling.
  nativeSchema?: boolean;
}
```

Images are ordered Pi SDK `ImageContent` attachments via `session.prompt(text, { images })`, not text embedded in a prompt. PNG, JPEG, WebP and GIF MIME types and base64 syntax are validated before dispatch. A text-only model is rejected with a clear `invalid_request`, `not_submitted` failure. The adapter also rejects attachments omitted by SDK decoding/resizing before any provider call. Text-only requests remain unchanged. Structured generation preserves the same attachments on its isolated repair request.

Each request creates and disposes a new direct SDK session with in-memory history/settings, no active/custom tools, and an explicit resource loader returning no extensions, skills, instructions, templates or themes. File discovery, catalog files/network refresh, compaction, cache warming and provider/agent retries are disabled. The only system content is the task prompt and Pi's explicit SDK working-directory section.

The auth path must be absolute, in a private application-owned directory. Symlink auth files, group/world permissions and development Pi auth directories are rejected. Pi owns OAuth exchange, locked refresh and credential storage. Providers can revoke a token before its stated expiry, for example after a subscription change. A 401 then forces one locked refresh and one retry of the same request; a second 401 is reported as an authentication failure. Use a protected volume, never the running development Pi's writable auth file.

`PiResult` contains `text`, `model`, `provider`, Pi `usage`, `durationMs`, and `nativeSchema`. Native JSON Schema is applied via Pi's documented payload hook to Responses `text.format`, with `strict: true`. It defaults on when a schema is supplied, verified against gpt-6-luna. Disable it for unverified model choices. Codex commentary blocks are excluded from `PiResult.text`; only final or legacy unphased text reaches JSON validation. Commentary can contain provisional JSON followed by reasoning, even when the final answer satisfies the native schema.

```ts
generateStructured<T>(
  generator: TextGenerator,
  request: StructuredRequest<T>, // PiRequest + validator: z.ZodType<T>, validate?: (value: T) => boolean
  context: RequestContext,
  recordFailure: FailureRecorder,
): Promise<{ value: T; generation: PiResult; repaired: boolean }>
```

This validates JSON and optional cross-record checks and allows one isolated repair request. Extraction and research use it. Summary generation calls `generate()` directly with a native schema and validates locally, without structured repair turns. Luna has no local input character guard.

```ts
new PiOAuth(runtime: PiRuntime["modelRuntime"], loginTimeoutMs?: number)
  start(): Promise<OAuthStatus>
  status(): Promise<OAuthStatus>
  finish(id: string, redirectUrl: string): Promise<OAuthStatus>
  cancel(id?: string): Promise<void>
```

Start returns a login ID and provider authorization URL. Render that link, accept a pasted complete redirect URL, and poll status after finish. Finish rejects code-only URLs or absent state; Pi checks state against its PKCE flow. Pi's loopback callback can also finish directly. Login expires after 15 minutes. No tokens or callback URLs appear in status. After restart, credentials remain but an unfinished browser flow must restart.

`OAuthStatus` contains `provider`, `connected`, and nullable `login` with `id`, `phase`, `expiresAt`, optional `authorizationUrl` and safe `message`. Phases are starting, awaiting_redirect, exchanging, complete, failed and cancelled. Connected means a stored OAuth credential exists, not a successful live inference.

```ts
new JevClient(config: JevConfig)
  readonly supportsImages = true
  judge(template: JevTemplate, state: unknown, context: RequestContext, images?: readonly ModelImage[]): Promise<JevResult>
  test(context: RequestContext): Promise<JevResult>
  close(): Promise<void>

new EmbeddingClient(config: EmbeddingConfig)
  embed(texts: readonly string[], context: RequestContext): Promise<EmbeddingResult>
  test(context: RequestContext): Promise<EmbeddingResult>
  close(): Promise<void>
```

Both configs take `baseUrl`, `recordFailure`, optional `model`, `timeoutMs`, `connectTimeoutMs`, `requestMaxAttempts`. JEV also requires `apiKey` and accepts `prefixCache`, `onMetrics`. Embeddings accept `dimensions`, default 4096.

JEV template names and state fields. The pipeline uses JEV for coherence, representative selection, eligibility and interest. Extraction uses Pi with caption coordinates, attached still images and local validation. Image-derived reports keep attachment provenance separately from exact caption quotations. Grouping calls JEV's `duplicate` template directly for each uncached pair and retains pair receipts and checkpoints. It does not fall back to Pi. Link assessment uses one Pi call across a revision's own links and extracted reports. Empty extraction makes no link-assessment call. `link_relevance` v4 requires a specific reported event association and excludes channel footers, navigation and broad vendor/category overlap; it does not match source-only posts to the catalogue.

| Template | State | Answer |
| --- | --- | --- |
| story_count | message.text | count: choice none, 1 through 20, more |
| link_relevance | story, link, anchor, surroundingText | relevance: relevant, irrelevant, uncertain |
| duplicate | mention, candidate | relation: same, related, unrelated |
| media_identity | comparisonVersion plus exactly two ordered image attachments | relation: same, different, unresolved |
| media_relevance | story plus one whole-image attachment | relation: relevant, irrelevant, unresolved |
| interest | story, interestProfile | interest: score index 0 through 9 |
| representative | story, left, right | best: left or right |

Instructions, option ordering and question serialization are frozen. Candidate text and the interest profile stay in state. Group ready work by template in the host processing loop. Each input is one HTTP request, not a server batch job. `jevTemplates` exposes prompt versions. `interestScore(answer)` rounds the weighted zero-based index and adds one to produce a 1–10 application score.

`JevResult` contains `model`, `template`, `promptVersion`, validated `answers`, raw provider token `usage` and `metrics`. Persisted usage normalizes full input by subtracting cache read/write subsets; the returned usage/metrics do not change. Inconsistent counters leave accounting usage unknown. Metrics contain dispatch duration, request ID, cached tokens, cache-write tokens and queue milliseconds when available. Prefix mode is explicit in every request and defaults off. Small synthetic checks passed, but they do not establish accuracy on real Telegram messages.

Ollama receives `POST /api/embed`, `options.num_ctx: 2048`, `truncate: false`. Vector count, dimensions, finite values, nonzero content and returned model are checked. No truncation or output-dimension reduction is applied. `EmbeddingResult` contains `model`, `vectors`, `dimensions`, `durationMs`, optional `promptTokens`, and `inputVersion: "plain-text-ctx2048-v1"`. Cache keys must include model, dimensions, input version and input. The host owns judgment/embedding caches and corpus re-embedding.

## Direct media identity and relevance

```ts
import { compareMediaIdentity, JevClient } from "./models/index.js";

const result = await compareMediaIdentity(
  jev,                      // JevClient with its normal config and recorders.
  [leftImage, rightImage],   // Exactly two ModelImage values, in this order.
  context,                  // Stable per-pair operationId, attempt and optional signal.
  recordGenerationFailure,
);
// result: { decision: "same" | "different" | "unresolved", judgment: JevResult }
```

`ModelImage` contains raw base64 `data` and a `mimeType`. The client sends images as an ordered top-level `images` array of `data:image/png;base64,...`, `data:image/jpeg;base64,...` or `data:image/webp;base64,...` URLs in the same `/v1/systemone` request as `state` and `questions`. Images never go into text state. Text-only requests omit `images` and do not query vision status.

`compareMediaIdentity(jev, images, context, recordFailure)` makes one direct JEV judgment. No Pi/OpenAI call, visual-description extraction, structured repair, or alternate-model fallback occurs. JEV compares both complete canvases, including collages, corresponding panels and insets across attachments. Matching internal scenes are not compared against one another within one attachment. Identifiable reuse may survive incidental crops, captions, borders and recompression. A shared topic, logo or caption alone is not identity, and a single common panel does not establish identity of otherwise different collages.

The result contains the direct `judgment` receipt and an explicit decision. `unresolved` means insufficient readable or distinctive visual evidence, not proof of difference. Provider, cancellation, context-budget and invalid-output errors propagate from the helper. `judgeMedia(left, right, storyId, settings, signal?)` compresses both complete inputs to WebP with the same optional signal, passes it into JEV context, and conservatively returns `unresolved` on failure so both sources survive.

JEV uses `operationId + ":jev"` and a matching stage suffix when supplied. Attempt and signal are preserved. The adapter keeps normal JEV failure and usage accounting. Diagnostics and usage receipts contain no image bytes, source text, credentials or provider payloads. Include `MEDIA_IDENTITY_VERSION`, `jevTemplates.media_identity.version`, image identities, preparation policy and JEV endpoint/model in identity cache keys. The direct-image version invalidates the former description-based cache. Pi provider/model settings no longer affect identity cache keys. The old evidence, generation and repair result fields and `MediaVisualEvidence` contract are removed.

Media relevance also calls JEV directly, one attachment per request:

```ts
const receipt = await jev.judge("media_relevance", { story }, context, [image]);
// receipt.answers.relation: choice relevant | irrelevant | unresolved
```

`classifyMediaRelevance()` in `media-relevance.ts` wraps that request and returns attachment decisions, not textual descriptions. The story contains headline, summary, chosen excerpt and extracted mentions. The static template inspects the whole canvas and requires positive story-specific evidence. It rejects generic logos, bylines, ads and unrelated roundup items. A named mission patch or an editorial portrait of the story's named subject can qualify; an unrelated author's byline portrait cannot. Only positive `relevant` decisions survive optional relevance selection. Unresolved inputs are omitted and leave selection provisional. `filterRelevantMedia(..., signal?)` passes the final optional signal through compression and JEV. Selection has no Pi/OpenAI call or fallback. Other generation tasks still use Pi.

### Verified image transport and budget

The bridge's `/docs` specifies a top-level array of at most four images, each with at most 8,000,000 decoded bytes and 16,000,000 pixels. PNG, JPEG and WebP are supported, not GIF. The adapter validates count, MIME, bounded canonical base64, container signatures and encoded dimensions before capability or inference HTTP calls. This header validation is not a full image decoder; the provider still validates complete decoding. The shared Pi image schema and its GIF support are unchanged.

For every image request, `/local/status` must report `visionEnabled: true`, a usable `maxImages` and a positive integer `imageMaxTokens`. Missing, disabled or invalid capability metadata fails before classifier dispatch, even with explicit `contextTokens`. The verified local status reported four images and `imageMaxTokens: 256`. A live red/blue comparison completed in about three seconds; that checks transport, not general identity accuracy.

The text tokenizer cannot count vision tokens. The guard still measures ALL prepared state, question instructions, choices and formatting, then adds `image count * imageMaxTokens` to the framing reserve. No image call skips text checks, clips text or invents evaluated usage. A request must fit the combined budget or it fails with numeric-only `context_limit` metadata before dispatch. The image cap comes from serving status, not a hardcoded assumption about 256 tokens. Unavailable status fails closed rather than guessing a reservation.

Image requests force `X-AutoJev-Prefix-Cache: false` and `X-AutoJev-Cache-Mode: none`, regardless of client prefix settings. Text measurement uses that same non-prefix rendering order because the server bypasses caches for image requests. Text-only cache behavior is unchanged. Budget reservations are not billed usage; accounting uses only the provider's returned token counts and cache counters.

## Failure record

`ModelFailure` contains `operationId`, `service`, `kind`, safe `message`, `attempt`, `failedAt`, nullable `nextRetryAt`, `retryable`, `outcome`, `durationMs`, optional HTTP `status` and `requestId`, and optional allowlisted `providerErrorCode`, `transportKind`, `streamEvent`. Unrecognized structured codes are labeled `unrecognized`, never copied. Arbitrary provider messages, event bodies, token deltas and payloads are not persisted. The sole prose exception is `providerContextLimit.message`, validated against an anchored numeric-only context-size rejection grammar of at most 200 characters. Its bounded `requestTokens` and `contextTokens` retain exact input-capacity evidence, not evaluated/billed usage. Unknown prose, extra fields and inconsistent counters are dropped. AutoJev's `exceed_context_size_error` maps to `context_limit`; authentication/model/service errors remain separate. A bare `invalid_request` is not proof of item-local rejection. All pipeline/UI request-attempt recorders use `failureResponseMetadata` to revalidate these labels before storing JSON. Services are jev, embedding and pi. Outcomes are not_submitted, rejected and unknown. Completed replies rejected by local structured validation use rejected; interrupted streams stay unknown. Failure kinds are authentication, model_unavailable, invalid_request, context_limit, throttled, transient, timeout, cancelled, invalid_output and unknown.

HTTP 200 only acknowledges SSE headers. Pi captures top-level `error` / `response.error`, `response.failed`, and unsuccessful terminal envelopes. Known server codes, SDK EOF messages and abrupt transport termination are recoverable under the configured attempt cap; authentication, request/context, filtered/truncated output and malformed SSE JSON remain correction-required. Opaque errors are not made retryable merely because a request took a long time. Local deadline/cancellation labels stay distinct from upstream timeouts and preserve any observed HTTP status.

Pi receives the configured `timeoutMs` and no provider retries. The adapter's dispatch timer bounds total completion. There is no 900-second override in this adapter. An upstream/proxy termination can occur earlier; elapsed time alone cannot identify it.

## Live evidence and remaining checks

Synthetic adapter checks passed through localhost JEV/Ollama and actual Codex OAuth. Safe reports are in `tmp/models-live-*-report.jsonl`. gpt-6-luna produced Russian prose and native-schema output without repair, including a probe asking it to violate the schema. JEV returned valid response shapes for every template and reused 533 prefix tokens on consecutive story-count calls. Ollama returned 4096-dimensional vectors and rejected an over-context input with HTTP 400 instead of truncating.

Browser login completion by the user and container-to-host connectivity remain deployment checks. Unit tests cover UI flow, cancellation, secret-safe status, built-in locked refresh, direct SDK isolation/schema injection, shared dispatch, metadata persistence and response validation. Persisted retry scheduling, result caching, corpus re-embedding, stage grouping and endpoint/UI wiring belong to the host.

Usage-outbox writes retain their call ID and a durable `_delivery` attempt/deadline. Recovery backs off using the saved startup retry settings and stops after `requestMaxAttempts`, including the original write. Exhausted or malformed files are retained with a `.json.failed` suffix for inspection, not automatically replayed. Legacy records without delivery metadata are due immediately. Storage recovery never reruns inference.
