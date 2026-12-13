---
"@alauda/doom": patch
---

Add bounded, jittered waits and retries for explicit gateway refusals and known temporary failures during translation and review. Honor positive `Retry-After` values within the added wait budget. The translation calls and judge readings for a page share one budget.

Keep the existing provider and model-call retries available when a failure receives no added wait or the added retry budget runs out. Classify the final model failure in the page summary and preserve its original message, in-stream type and code, and added wait time. Recognize stream errors across mixed SSE line endings.
