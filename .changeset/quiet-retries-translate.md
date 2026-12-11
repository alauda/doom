---
"@alauda/doom": patch
---

Retry transient translation gateway refusals with bounded jittered backoff, honor `Retry-After`, and report exhausted quota or concurrency refusals separately from deterministic errors.
