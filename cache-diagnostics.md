# HTTP cache diagnostics

Set `telemetry.cacheDiagnosticsPath` to an absolute JSONL filename and reload the plugin or restart DSH. Omit the setting to disable. The observer uses AsyncLocalStorage around LLM stream iteration and a shared, reference-counted global fetch wrapper; calls outside an enabled session scope are untouched. No installed DSH files are modified.

Supported capture: OpenAI-compatible `/chat/completions` requests with a string JSON body using global fetch. Other protocols, custom transports, Request-object bodies and requests without session IDs are not captured. Absence of a log record is not evidence of cache stability.

Request records contain SHA-256 digests for each serialized message, tools, cache key, the remaining request configuration and endpoint; session IDs are hashed. `requestKind` is `main` for ordinary requests and `auxiliary` when DSH supplies a nonempty `purpose` (e.g. session title). The purpose itself is not logged. The previous request link and first differing message index compare the same session/endpoint/model/purpose across turns, sharing the existing 128-entry limit. The first request has unknown stability. Message-level equality does not prove the provider's internal token prefix or caching policy. Configuration comparison includes stream/generation settings, so a change is evidence to inspect, not necessarily a cache cause.

Response records contain status and allowlisted request IDs. Usage records contain only allowlisted numeric upstream counters and constrained response/model/system-fingerprint identifiers. A missing cached_tokens field remains missing; zero remains zero. Prompt text, generated text, image bytes, credentials and arbitrary headers are never logged. The bounded TransformStream propagates cancellation and transport errors without a cloned-response buffer. Do not treat an incomplete/unsupported capture as zero cache usage.

HTTP diagnostics forward the original response chunks by default. Set `telemetry.repairMalformedSse: true` in the bundle or `repairMalformedSse: true` in the standalone plugin to enable the compatibility fix independently of logging. It restores missing blank lines between complete `data:` records in successful streaming chat responses. Each line must independently contain a JSON object with a `choices` array, except for an optional final `[DONE]`. Valid multiline JSON, named events and unrecognized payloads pass through unchanged. When logging is enabled, an `sse-repair` record reports the request and event count. The fetch wrapper is installed only if HTTP logging or repair is enabled.

### Diagnosing missing cache reads

Join records by `request`. Check HTTP status, `stream` and `includeUsage` (null if unspecified). The observer does not change `stream_options`. For successful, fully captured responses use one `complete.cacheRead` per request, not the sum of `usage` events. Completion is recorded on SSE `[DONE]` or body EOF. A `capture-gap`, `captureGap: true`, transport error or missing completion means capture may be incomplete; do not infer missing upstream usage from it. Old logs lack these classifications.

- `reported`: `tokens` is the last valid nonnegative observation, including zero. `source` identifies the field: `prompt_tokens_details.cached_tokens`, `input_tokens_details.cached_tokens`, `prompt_cache_hit_tokens`, `cache_read_input_tokens` or `cached_tokens` (in precedence order). Multiple aliases are not added together.
- `missing-counter`: usage observed without a recognized cache read count. `invalid-counter` indicates an unusable value without another valid observation.
- `no-usage`: no usage object observed. For streaming requests check whether the adapter requested usage and whether the gateway returned it. Absent counts stay null, not zero.

Rotation: use a dedicated absolute path with a single writer. Before a record would exceed the 8 MiB file limit, the writer renames the active file to `<path>.1`, replacing the previous archive, then appends to a new active file. This also handles a full file on startup. The archive and active file can contain different events from the same request; read the archive first and correlate by `request`. Rotation preserves in-memory prefix comparisons. Reload the plugin or restart DSH after upgrading the implementation.

Limits: a 256 KiB asynchronous write queue, 128 previous session/route entries, and 1 MiB per buffered SSE event or JSON response. Queue overflow, an oversized individual record, or a rotation/write failure stops capture with one warning. Resolve the cause and reload to resume. Queued writes drain on disposal. Initialization failure disables diagnostics while preserving telemetry. Oversized events emit capture-gap and stop parsing that response. Response URL, redirected/type metadata and clone metadata are preserved. No automatic retry or inference warmup occurs. A restart/reload is required after source changes; configuration on disk alone does not prove the running process loaded the observer.

## Turn telemetry vs. HTTP diagnostics

`prefixChanges` and the A/B comparison now refer to main conversation changes only. `prefixStats.main` and `prefixStats.auxiliary` count comparisons and changes independently. Turn telemetry retains just the latest baseline per kind across turns and skips comparisons when provider, model or purpose changes. Request and token totals still include both kinds. `cacheReadGaps.noUsage` counts attempts with no adapter usage; `missingCounter` counts those with usage but no valid cache read count.

Turn summaries use the host adapter's normalized usage events, not the HTTP log. Adapter `inputTokens` is uncached input; a raw HTTP `prompt_tokens` value may be total input, including cache hits. Each cache total (`usage.cacheReadTokens` / `usage.cacheWriteTokens`) sums the last reported value per stream attempt. `null` means no attempt reported that field; explicit zero counts as a report. `cacheUsageCoverage` gives `readReported`, `writeReported`, and `streamAttempts`. If either numerator is below the denominator, its total covers only the reporting attempts. With stream tracking disabled or unavailable, coverage is zero and both totals are `null`.

An adapter may omit a counter even when HTTP sent an explicit zero, and an adapter stream attempt need not map one-to-one to a network request. Use HTTP JSONL for per-request upstream fields and prefix/config checks. Neither source can infer a provider cache outcome from a missing counter.

Interpretation:
- prefixStable=false: inspect the first changed message and request conversion.
- Stable messages/config plus absent cache counters: investigate gateway usage reporting.
- Stable messages/config plus explicit zero: investigate provider routing, retention and eviction; this alone does not prove a provider defect.
- Model/endpoint changes start a new comparison baseline.

Store local diagnostics outside the repository, e.g. `/path/to/.dsh/diagnostics/cache-http.jsonl` (Windows: `C:/Users/<Username>/.dsh/diagnostics/cache-http.jsonl`). After restart, verify a request/response/usage sequence during normal usage before relying on the capture. No paid inference requests are needed for unit verification.
