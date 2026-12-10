import { getDefaultTerm } from '../../shared/default-term.js'
import { useLang } from '../hooks/useTranslation.js'
import { handleCJKWhitespaces } from '../utils.js'

import { Markdown } from './Markdown.js'
import type { TermProps } from './Term.js'

export const Term = ({ name, textCase }: TermProps) => {
  const lang = useLang()
  const text = handleCJKWhitespaces(getDefaultTerm(name, lang, textCase))
  return <Markdown inline>{text}</Markdown>
}

export default Term
