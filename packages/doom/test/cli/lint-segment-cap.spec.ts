import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, beforeEach, describe, expect, test } from '@rstest/core'

const lintUrl = pathToFileURL(path.resolve('packages/doom/src/cli/lint.ts'))
// Resolve the source loader from Doom, even when the CLI starts in a fixture.
const loader = `data:text/javascript,${encodeURIComponent(
  `import { register } from 'node:module'; register('@swc-node/register/esm', ${JSON.stringify(lintUrl.href)})`,
)}`
const entry = `
  import { lintCommand } from ${JSON.stringify(lintUrl.href)}
  lintCommand.option('-i, --ignore', 'Ignore internal routes')
  await lintCommand.parseAsync(process.argv.slice(1), { from: 'user' })
`
const rule = 'doom-lint:unsplittable-block'

let checkout: string

beforeEach(() => {
  checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'doom-lint-'))
  git('init', '--quiet')
  put(
    'doom.config.yml',
    'root: docs\nlang: en\ntranslate:\n  segmentHardCap: 128\n',
  )
})

afterEach(() => {
  fs.rmSync(checkout, { recursive: true, force: true })
})

function git(...args: string[]) {
  return execFileSync('git', ['-C', checkout, ...args], {
    encoding: 'utf8',
  }).trim()
}

function put(relativePath: string, content: string) {
  const file = path.join(checkout, relativePath)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function commit() {
  git('add', '--', 'docs', 'doom.config.yml')
  git(
    '-c',
    'user.name=Doom Test',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '--quiet',
    '-m',
    'Add documentation',
  )
  return git('rev-parse', 'HEAD')
}

function page(blockSize: number, frontmatter = '') {
  // A plain paragraph serializes with one trailing newline.
  return `---\ntitle: Example\n${frontmatter}---\n\n${'x'.repeat(blockSize - 1)}\n`
}

function lint(base?: string, args: string[] = []) {
  const env = {
    ...process.env,
    DOOM_LINT_PR_BASE: base,
    RAW_TERMS_URL: 'data:text/yaml,%5B%5D',
    PARSER_NO_WATCH: 'true',
    SWC_NODE_PROJECT: path.resolve('tsconfig.json'),
    FORCE_COLOR: '0',
  }
  if (base === undefined) {
    delete env.DOOM_LINT_PR_BASE
  }

  const result = spawnSync(
    process.execPath,
    [
      '--import',
      loader,
      '--input-type=module',
      '-e',
      entry,
      '--',
      '-i',
      '--no-cspell',
      ...args,
    ],
    { cwd: checkout, env, encoding: 'utf8' },
  )
  if (result.error) {
    throw result.error
  }
  return { status: result.status, output: result.stdout + result.stderr }
}

describe('lint checks whether translation can split changed pages', () => {
  test('checks English translation sources on a Chinese-default site', () => {
    put(
      'doom.config.yml',
      'root: docs\nlang: zh\ntranslate:\n  segmentHardCap: 128\n',
    )
    put('docs/en/guide.md', page(127))
    put('docs/zh/guide.md', page(127))
    const base = commit()
    put('docs/en/guide.md', page(164))
    commit()

    const { status, output } = lint(base)
    expect(output).toContain('en/guide.md:5')
    expect(output).toContain('164 characters')
    expect(status).toBe(1)
  })

  test('does not block edits to Chinese targets on a Chinese-default site', () => {
    put(
      'doom.config.yml',
      'root: docs\nlang: zh\ntranslate:\n  segmentHardCap: 128\n',
    )
    put('docs/en/guide.md', page(127))
    put('docs/zh/guide.md', page(127))
    const base = commit()
    put('docs/zh/guide.md', page(164))
    commit()

    const { status, output } = lint(base)
    expect(output).not.toContain(rule)
    expect(status).toBe(0)
  })

  test('accepts an explicit translation source independent of site language', () => {
    put('docs/en/guide.md', page(127))
    put('docs/zh/guide.md', page(127))
    const base = commit()
    put('docs/zh/guide.md', page(164))
    commit()

    const { status, output } = lint(base, ['--translation-source', 'zh'])
    expect(output).toContain('zh/guide.md:5')
    expect(status).toBe(1)
  })

  test('skips hidden source directories outside the translation glob', () => {
    put('docs/en/guide.md', page(127))
    put('docs/en/.drafts/topic.md', page(127))
    const base = commit()
    put('docs/en/.drafts/topic.md', page(164))
    commit()

    const { status, output } = lint(base, ['-g', 'en/.drafts/topic.md'])
    expect(output).not.toContain(rule)
    expect(status).toBe(0)
  })

  test('fails a PR and reports the page, line, size and configured cap', () => {
    put('docs/en/with spaces/guide.mdx', page(127))
    const base = commit()
    put('docs/en/with spaces/guide.mdx', page(129))
    commit()

    const { status, output } = lint(base)
    expect(output).toContain(rule)
    expect(output).toContain('en/with spaces/guide.mdx:5')
    expect(output).toContain('129 characters')
    expect(output).toContain('128')
    expect(output).toContain('Split')
    expect(status).toBe(1)
  })

  test('finds changes from the full PR range and ignores unchanged pages', () => {
    put('docs/en/unchanged.md', page(129))
    put('docs/en/first.md', page(127))
    put('docs/en/second.md', page(127))
    const base = commit()
    put('docs/en/first.md', page(129))
    commit()
    put('docs/en/second.md', page(128))
    commit()

    const { status, output } = lint(base)
    expect(output).toContain('en/first.md:5')
    expect(output).not.toContain('en/unchanged.md')
    expect(output).not.toContain('en/second.md')
    expect(status).toBe(1)
  })

  test('passes when a PR changes only a page at the configured cap', () => {
    put('docs/en/unchanged.md', page(129))
    put('docs/en/guide.md', page(127))
    const base = commit()
    put('docs/en/guide.md', page(128))
    commit()

    const { status, output } = lint(base)
    expect(output).not.toContain(rule)
    expect(status).toBe(0)
  })

  test('reports oversized pages as warnings when there is no PR base', () => {
    put('docs/en/guide.md', page(129))
    commit()

    const { status, output } = lint()
    expect(output).toContain(rule)
    expect(output).toContain('en/guide.md:5')
    expect(status).toBe(0)
  })

  test('keeps existing lint errors even when the PR has no changed pages', () => {
    put('docs/en/invalid.js', 'missingIdentifier()\n')
    const base = commit()

    const { status, output } = lint(base)
    expect(output).toContain('no-undef')
    expect(output).not.toContain(rule)
    expect(status).toBe(1)
  })

  test('leaves a successful run quiet for a legal empty PR diff', () => {
    put('docs/en/guide.md', page(129))
    const base = commit()

    const { status, output } = lint(base)
    expect(output).not.toContain(rule)
    expect(status).toBe(0)
  })

  test('leaves a branch run quiet for a page smaller than the cap', () => {
    put('docs/en/guide.md', page(127))
    commit()

    const { status, output } = lint()
    expect(output).not.toContain(rule)
    expect(status).toBe(0)
  })

  test('fails clearly when the PR base variable is set to empty', () => {
    put('docs/en/guide.md', page(127))
    commit()

    const { status, output } = lint('')
    expect(output).toContain('DOOM_LINT_PR_BASE')
    expect(output).toContain('40')
    expect(status).toBe(1)
  })

  test('fails clearly when the PR base commit is unavailable', () => {
    put('docs/en/guide.md', page(127))
    commit()

    const { status, output } = lint('1'.repeat(40))
    expect(output).toContain('DOOM_LINT_PR_BASE')
    expect(output).toContain('commit')
    expect(status).toBe(1)
  })

  test('fails clearly when Git cannot read the PR diff', () => {
    put('docs/en/guide.md', page(127))
    const base = commit()
    const tree = git('rev-parse', `${base}^{tree}`)
    put('docs/en/guide.md', page(128))
    commit()
    fs.unlinkSync(
      path.join(checkout, '.git', 'objects', tree.slice(0, 2), tree.slice(2)),
    )

    const { status, output } = lint(base)
    expect(output).toContain('DOOM_LINT_PR_BASE')
    expect(output).toContain('diff')
    expect(status).toBe(1)
  })

  test('skips pages with auto-translation disabled and copy-only pages', () => {
    put(
      'docs/en/skipped.md',
      page(127, 'i18n:\n  disableAutoTranslation: true\n'),
    )
    put('docs/en/apis/crds/copied.md', page(127))
    const base = commit()
    put(
      'docs/en/skipped.md',
      page(129, 'i18n:\n  disableAutoTranslation: true\n'),
    )
    put('docs/en/apis/crds/copied.md', page(129))
    commit()

    const { status, output } = lint(base)
    expect(output).not.toContain(rule)
    expect(status).toBe(0)
  })

  test('does not check documents outside the lint glob', () => {
    put('docs/en/selected.md', page(127))
    put('docs/en/other.md', page(129))
    commit()

    const { status, output } = lint(undefined, ['-g', 'en/selected.md'])
    expect(output).not.toContain(rule)
    expect(status).toBe(0)
  })
})
