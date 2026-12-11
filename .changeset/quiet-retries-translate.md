---
"@alauda/doom": patch
---

Use bounded, jittered retries for temporary HTTP, network, and in-stream model failures during translation and review. Honor valid `Retry-After` headers. Retry HTTP 408, 409, 429 and most 5xx responses, as well as stream-reported server errors, overload, rate limits, and quota refusals. Stop immediately on other 4xx responses, HTTP 501, 505, 506, 508, 510 and 511, and in-stream authentication or invalid request errors.

Use `doom-translate:quota-or-concurrency` for exhausted rate, quota, or concurrency refusals, `doom-translate:transient-gateway` for other persistent gateway or network failures, and `doom-translate:deterministic-error` for errors that stop the call immediately.

Recognize in-stream errors with mixed SSE line endings and carry the error type, code, and accumulated wait in the final diagnostic. Apply local jittered backoff when a valid `Retry-After` delay has already elapsed.
