---
"@alauda/doom": patch
---

Report source blocks that are too large for the translation segmenter to split. Lint uses the same source enumeration, page preparation, site configuration, and segmentation as translation. Match a custom translation source with `doom lint --translation-source <language>`. A verified PR merge base in `DOOM_LINT_PR_BASE` limits errors to changed source pages. A valid empty diff passes this check, while an invalid base or failed diff emits a diagnostic and fails lint. With the variable unset, oversized blocks produce warnings.
