---
"@alauda/doom": patch
---

Retry temporary HTTP and network failures during translation and review with bounded, jittered backoff. Use the actual HTTP status to stop on authentication and invalid request errors, and honor valid `Retry-After` headers. Report exhausted quota or concurrency refusals separately from persistent gateway or network failures.
