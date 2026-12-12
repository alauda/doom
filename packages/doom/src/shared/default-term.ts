import { capitalize } from 'es-toolkit'

import { namedTerms, type TermName } from '../terms.ts'

import type { Language } from './constants.ts'

export const getDefaultTerm = (
  name: string | undefined,
  lang: Language,
  textCase?: string,
) => {
  if (!name || !Object.hasOwn(namedTerms, name)) {
    return
  }

  const term = namedTerms[name as TermName]
  const text = term[lang] || term.en
  switch (textCase) {
    case 'lower':
      return text.toLowerCase()
    case 'upper':
      return text.toUpperCase()
    case 'capitalize':
      return text.split(/\b/).map(capitalize).join('')
    default:
      return text
  }
}
