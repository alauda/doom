import fs from 'node:fs'
import path from 'node:path'

import type { PageIndexInfo, RspressPlugin } from '@rspress/core'

import { getDefaultTerm } from '../../shared/default-term.ts'
import { Language } from '../../shared/index.ts'
import { baseResolve } from '../../utils/index.ts'

const MDX_COMMENT_PATTERN = /\{\/\*[\s\S]*?\*\/\}/g
const HTML_COMMENT_PATTERN = /<!--(?:(?!<!--)[\s\S])*?-->/g
const JSX_TAG_PATTERN = /<\/?[A-Za-z](?:[^<>"']|"[^"]*"|'[^']*')*>/g
const TERM_PATTERN = /<Term\b([^>]*)>([\s\S]*?)<\/Term>|<Term\b([^>]*)\/>/g
const TERM_NAME_PATTERN = /\bname\s*=\s*["']([^"']+)["']/
const TEXT_CASE_PATTERN = /\btextCase\s*=\s*["']([^"']+)["']/
const DIRECTIVE_PATTERN = /:::[a-z-]+\s*|:::/gi
const MARKDOWN_LINK_PATTERN = /\[([^\]]+)\]\([^)]*\)/g

const termText = (attributes: string, language: Language) =>
  getDefaultTerm(
    TERM_NAME_PATTERN.exec(attributes)?.[1],
    language,
    TEXT_CASE_PATTERN.exec(attributes)?.[1],
  ) ?? ''

const omitMarkup = (text: string, pattern: RegExp) => {
  const parts: string[] = []
  let end = 0
  for (const match of text.matchAll(pattern)) {
    parts.push(text.slice(end, match.index))
    end = match.index + match[0].length
  }
  parts.push(text.slice(end))
  return parts.join('')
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

  let cleaned = summary
  let previous: string
  // Removing markup can expose another tag or comment on the next pass.
  do {
    previous = cleaned
    const withoutComments = omitMarkup(
      omitMarkup(cleaned, MDX_COMMENT_PATTERN),
      HTML_COMMENT_PATTERN,
    )
    const withTerms = withoutComments.replace(
      TERM_PATTERN,
      (
        _match,
        pairAttributes: string,
        _children: string,
        selfAttributes: string,
      ) => termText(pairAttributes || selfAttributes || '', language),
    )
    cleaned = omitMarkup(withTerms, JSX_TAG_PATTERN)
      .replace(DIRECTIVE_PATTERN, '')
      .replace(MARKDOWN_LINK_PATTERN, '$1')
  } while (cleaned !== previous)

  return cleaned.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim()
}

const cleanPage = (page: PageIndexInfo, fallbackLanguage: Language) => {
  const language = Object.hasOwn(Language, page.lang)
    ? (page.lang as Language)
    : fallbackLanguage
  const cleaned = cleanPageSummary(page.description, language)
  if (cleaned) {
    page.description = cleaned
  } else if (page.description) {
    page.description = cleanPageSummary(page.title, language)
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
  builderConfig: {
    tools: {
      rspack(_config, { appendPlugins, rspack }) {
        if (!expandTerms) {
          return
        }
        const components = baseResolve('runtime/components')
        const source = path.join(components, '_DefaultTerm.tsx')
        const replacement = fs.existsSync(source)
          ? source
          : path.join(components, '_DefaultTerm.js')
        // Replace Doom's Term in both build targets. Other users of the
        // overrides hook, such as the navigation title, keep their behavior.
        appendPlugins(
          new rspack.NormalModuleReplacementPlugin(
            /(?:^|[\\/])Term\.(?:js|tsx)$/,
            (data) => {
              if (
                data.context === components ||
                path.dirname(data.request) === components
              ) {
                data.request = replacement
              }
            },
          ),
        )
      },
    },
  },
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
