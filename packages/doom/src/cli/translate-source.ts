import { removeLeadingSlash } from '@rspress/shared'
import { glob } from 'tinyglobby'

import {
  mdProcessor,
  mdxProcessor,
  normalizeImgSrc,
  type NormalizeImgSrcOptions,
} from '../plugins/index.js'

import {
  escapeMarkdownHeadingIds,
  getMatchedDocFilePaths,
  translateCodeFile,
} from './helpers.js'
import { maskAst } from './translate-mask.js'

export const DEFAULT_TRANSLATION_SOURCE = 'en'

export async function findTranslationSourceFiles(
  sourceDir: string,
  patterns: string[],
) {
  const matched = await glob(patterns.map(removeLeadingSlash), {
    absolute: true,
    cwd: sourceDir,
    onlyFiles: false,
  })
  return new Set((await getMatchedDocFilePaths(matched)).flat())
}

export function prepareTranslationSource(
  filePath: string,
  sourceContent: string,
  normalizeOptions: NormalizeImgSrcOptions,
) {
  const isMdx = filePath.endsWith('.mdx')
  const processor = isMdx ? mdxProcessor : mdProcessor
  const ast = processor.parse(escapeMarkdownHeadingIds(sourceContent))
  const tree = {
    ...ast,
    children: ast.children.map((child) =>
      translateCodeFile(
        normalizeImgSrc(child, normalizeOptions),
        normalizeOptions,
      ),
    ),
  }

  // The segmenter measures what the model receives after masking.
  const maskEntries = maskAst(tree)
  const maskedSource = processor.stringify(tree)
  return { isMdx, processor, tree, maskEntries, maskedSource }
}
