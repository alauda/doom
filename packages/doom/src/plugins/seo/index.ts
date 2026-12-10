import type { PageIndexInfo, RspressPlugin } from '@rspress/core'

import type { Language } from '../../shared/index.ts'
import { namedTerms, type TermName } from '../../terms.ts'

const MDX_COMMENT_PATTERN = /\{\/\*[\s\S]*?\*\/\}/g
const JSX_TAG_PATTERN = /<\/?[A-Z][^>]*>/gi
const TERM_PATTERN = /<Term\b([^>]*)>([\s\S]*?)<\/Term>|<Term\b([^>]*)\/>/g
const TERM_NAME_PATTERN = /\bname\s*=\s*["']([^"']+)["']/
const TEXT_CASE_PATTERN = /\btextCase\s*=\s*["']([^"']+)["']/

const termText = (attributes: string, language: Language) => {
  const name = TERM_NAME_PATTERN.exec(attributes)?.[1] as TermName | undefined
  const term = name
    ? namedTerms[name][language] || namedTerms[name].en
    : undefined
  if (!term) {
    return ''
  }

  const textCase = TEXT_CASE_PATTERN.exec(attributes)?.[1]
  if (textCase === 'lower') {
    return term.toLowerCase()
  }
  if (textCase === 'upper') {
    return term.toUpperCase()
  }
  if (textCase === 'capitalize') {
    return term.replace(/\b\w/g, (letter) => letter.toUpperCase())
  }
  return term
}

/**
 * Converts source markup that leaked into a page summary into readable text.
 * This function is used only for page metadata and search-index fields.
 */
export const cleanPageSummary = (
  summary: string | undefined,
  language: Language = 'en',
) => {
  if (!summary) {
    return summary
  }

  return summary
    .replace(MDX_COMMENT_PATTERN, '')
    .replace(
      TERM_PATTERN,
      (
        _match,
        pairAttributes: string,
        _children: string,
        selfAttributes: string,
      ) => termText(pairAttributes || selfAttributes || '', language),
    )
    .replace(JSX_TAG_PATTERN, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const extractRawDescription = (content: string) => {
  const lines = content.split(/\r?\n/)
  const description: string[] = []
  let foundH1 = false

  for (const line of lines) {
    if (/^#\s+/.test(line)) {
      foundH1 = true
      continue
    }
    if (foundH1 && /^##\s+/.test(line)) {
      break
    }
    if (foundH1 && line.trim()) {
      description.push(line.trim())
    }
  }

  return description.join(' ')
}

const cleanPage = (page: PageIndexInfo, language: Language) => {
  const sourceDescription = page.frontmatter.description
    ? page.description
    : page._flattenContent
      ? extractRawDescription(page._flattenContent)
      : page.description
  const cleaned = cleanPageSummary(sourceDescription, language)
  if (cleaned) {
    page.description = cleaned
  }
}

export const seoPlugin = ({
  language,
  expandTerms,
}: {
  language: Language
  expandTerms: boolean
}): RspressPlugin => ({
  name: 'doom-seo',
  extendPageData(page) {
    if (expandTerms) {
      cleanPage(page, language)
    }
  },
  modifySearchIndexData(pages) {
    if (expandTerms) {
      for (const page of pages) {
        cleanPage(page, language)
      }
    }
  },
})
