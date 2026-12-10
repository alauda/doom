import type { PageIndexInfo } from '@rspress/core'
import { describe, expect, test } from '@rstest/core'

import { cleanPageSummary, seoPlugin } from '#plugins/seo/index.ts'

const page = (description?: string) =>
  ({
    routePath: '/page',
    title: 'Page',
    toc: [],
    content: '正文 <Term name="product" />',
    description,
    frontmatter: {},
    lang: 'en',
    version: '4.5',
    _filepath: '/docs/page.mdx',
    _relativePath: 'page.mdx',
  }) as PageIndexInfo

describe('cleanPageSummary', () => {
  test.each([
    {
      name: 'MDX comments',
      input: '{/* cspell:disable-next-line */} Read this page',
      expected: 'Read this page',
    },
    {
      name: 'self-closing and paired component tags',
      input:
        '<K8sAPI name="widgets.example.io" /> Configure <Tabs><Tab>the cluster</Tab></Tabs>',
      expected: 'Configure the cluster',
    },
    {
      name: 'HTML tags',
      input: '<p>Read <strong>this</strong> page</p>',
      expected: 'Read this page',
    },
    {
      name: 'Term uses the default product name',
      input: 'Use <Term name="product" /> with <Term name="productShort" />.',
      expected: 'Use Alauda Container Platform with ACP.',
    },
    {
      name: 'empty summary',
      input: undefined,
      expected: undefined,
    },
  ])('$name', ({ input, expected }) => {
    expect(cleanPageSummary(input)).toBe(expected)
  })

  test('uses the language default and textCase for Term', () => {
    expect(
      cleanPageSummary('<Term name="product" textCase="upper" />', 'zh'),
    ).toBe('灵雀云容器平台')
    expect(
      cleanPageSummary('<Term name="productShort" textCase="capitalize" />'),
    ).toBe('ACP')
  })
})

describe('seoPlugin', () => {
  test('cleans page metadata and search index summaries only when enabled', async () => {
    const enabled = seoPlugin({ language: 'en', expandTerms: true })
    const metadata = page('Read <Term name="product" /> {/* note */}')
    metadata._flattenContent =
      '# Title\n\nRead <Term name="product" /> {/* note */}\n\n## Next'
    const index = page('Read <K8sAPI name="widgets.example.io" />')
    await enabled.extendPageData?.(metadata, true)
    await enabled.modifySearchIndexData?.([index], true)
    expect(metadata.description).toBe('Read Alauda Container Platform')
    expect(index.description).toBe('Read')
    expect(metadata.content).toContain('<Term')

    const disabled = seoPlugin({ language: 'en', expandTerms: false })
    const untouched = page('Read <Term name="product" />')
    await disabled.extendPageData?.(untouched, true)
    await disabled.modifySearchIndexData?.([untouched], true)
    expect(untouched.description).toBe('Read <Term name="product" />')
  })
})
