import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { logger } from '@rspress/core'
import type { UserConfig } from '@rspress/shared'
import matter from '@rspress/shared/gray-matter'
import { glob } from 'tinyglobby'

import {
  DEFAULT_COPY_ONLY_DIRECTORIES,
  type Language,
} from '../shared/index.js'

import { isDoc } from './helpers.js'
import { UnsplittableBlockError, planSegments } from './translate-segment.js'
import {
  findTranslationSourceFiles,
  prepareTranslationSource,
} from './translate-source.js'
import type { I18nFrontmatter } from './translate.js'

const git = promisify(execFile)
const baseVariable = 'DOOM_LINT_PR_BASE'

async function changedDocs(docsDir: string, base: string) {
  if (!/^[a-f\d]{40}$/i.test(base)) {
    throw new Error(
      `${baseVariable} must be a full 40-character Git commit SHA.`,
    )
  }

  try {
    const { stdout } = await git('git', ['-C', docsDir, 'cat-file', '-t', base])
    if (stdout.trim() !== 'commit') {
      throw new Error('Expected a commit')
    }
  } catch (error) {
    throw new Error(
      `${baseVariable} does not identify an available Git commit in the documentation checkout.`,
      { cause: error },
    )
  }

  try {
    // With --relative, Git lists paths from docsDir and omits files outside it.
    const { stdout } = await git('git', [
      '-C',
      docsDir,
      'diff',
      '--relative',
      '--name-only',
      '--no-renames',
      '--diff-filter=ACMT',
      '-z',
      base,
      'HEAD',
      '--',
    ])
    return new Set(
      stdout
        .split('\0')
        .filter(Boolean)
        .map((file) => path.resolve(docsDir, file)),
    )
  } catch (error) {
    throw new Error(
      `Cannot read the Git diff from ${baseVariable} to HEAD in the documentation checkout.`,
      { cause: error },
    )
  }
}

export async function lintSegmentCap(
  config: UserConfig,
  sourceLanguage: Language,
  filePaths: readonly string[],
) {
  const docsDir = config.root!
  const base = process.env[baseVariable]
  const changes =
    base === undefined ? undefined : await changedDocs(docsDir, base)
  const pages = filePaths.filter(
    (file) => isDoc(file) && (changes === undefined || changes.has(file)),
  )
  if (pages.length === 0) {
    return { errors: 0, warnings: 0 }
  }

  const { translate } = config
  const sourceDir = path.resolve(docsDir, sourceLanguage)
  const sourceFiles = await findTranslationSourceFiles(sourceDir, ['*'])
  const skipped = new Set([
    ...(await glob(config.internalRoutes ?? [], {
      absolute: true,
      cwd: docsDir,
    })),
    ...(await glob(
      translate?.copyOnlyDirectories ?? DEFAULT_COPY_ONLY_DIRECTORIES,
      {
        absolute: true,
        cwd: sourceDir,
      },
    )),
  ])
  let violations = 0

  for (const file of pages) {
    if (!sourceFiles.has(file) || skipped.has(file)) {
      continue
    }

    const relativePath = path.relative(docsDir, file)
    try {
      const sourceContent = await fs.readFile(file, 'utf8')
      const frontmatter = matter(sourceContent).data as I18nFrontmatter
      if (frontmatter.i18n?.disableAutoTranslation) {
        continue
      }

      const sourceBase = path.dirname(file)
      // Translation rewrites images and code paths for the target language,
      // then masks those values. Using the source directory keeps lint read-only
      // while producing the same segment input.
      const { processor, tree } = prepareTranslationSource(
        file,
        sourceContent,
        {
          sourceBase,
          targetBase: sourceBase,
          localPublicBase: path.resolve(docsDir, 'public'),
        },
      )
      planSegments({
        tree,
        processor,
        cap: translate?.segmentCap,
        hardCap: translate?.segmentHardCap,
        floor: translate?.segmentFloor,
      })
    } catch (error) {
      if (!(error instanceof UnsplittableBlockError)) {
        logger.warn(
          `${relativePath}: cannot check translation block size: ${error instanceof Error ? error.message : String(error)}`,
        )
        continue
      }

      const line = error.label.line ?? '?'
      const message = `${relativePath}:${line}: doom-lint:unsplittable-block: A block of ${error.size} characters cannot be split within the translation limit of ${error.hardCap}. Split the table or block. Adjust translate.segmentHardCap only if a higher limit is appropriate for this site.`
      if (changes === undefined) {
        logger.warn(message)
      } else {
        logger.error(message)
      }
      violations++
    }
  }

  return changes === undefined
    ? { errors: 0, warnings: violations }
    : { errors: violations, warnings: 0 }
}
