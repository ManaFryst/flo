import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import math from 'remark-math'
import { linkCitations, safeSources } from '../src/citations.ts'

const source = (id, url = `https://example.com/${id}`) => ({
  id, url, provider: 'example', retrieved: '2026-01-02T00:00:00Z',
})

function render(markdown, sources = [source(1)]) {
  return renderToStaticMarkup(createElement(Markdown, {
    skipHtml: true,
    remarkPlugins: [gfm, math],
    rehypePlugins: [[linkCitations, { sources: safeSources(sources), markdown }]],
  }, markdown))
}

test('links only safe citations with a matching positive run source ID', () => {
  const html = render('[1][2] [3] [4] [5] [6] [0] [01]', [
    source(1), source(2), source(4, 'javascript:alert(1)'), source(5, '//example.com'),
    source(6, 'https://user:secret@example.com'), source(0),
  ])
  assert.deepEqual([...html.matchAll(/<a href="([^"]+)"[^>]*>(.*?)<\/a>/g)].map(match => match.slice(1)), [
    ['https://example.com/1', '[1]'],
    ['https://example.com/2', '[2]'],
  ])
  assert.match(html, / \[3\] \[4\] \[5\] \[6\] \[0\] \[01\]/)
  assert.equal(render('[1]', []), '<p>[1]</p>')
})

test('leaves fenced and inline code, math, Markdown links and images intact', () => {
  const markdown = [
    'Prose **[2]** and `[2]` and $[2]$ and [label [2]](https://example.org) and ![2](https://example.org/a.png).',
    '',
    '```',
    '[2]',
    '```',
    '',
    '$$',
    '[2]',
    '$$',
    '',
    '[1]: https://example.org/reference',
    '',
    'See [1] and [reference][1].',
  ].join('\n')
  const html = render(markdown, [source(1), source(2)])
  assert.equal([...html.matchAll(/class="citation"/g)].length, 1)
  assert.match(html, /<strong><a href="https:\/\/example\.com\/2"[^>]*>\[2\]<\/a><\/strong>/)
  assert.match(html, /<code>\[2\]<\/code>/)
  assert.match(html, /<a href="https:\/\/example\.org">label \[2\]<\/a>/)
  assert.match(html, /<a href="https:\/\/example\.org\/reference">1<\/a>/)
  assert.match(html, /<img src="https:\/\/example\.org\/a\.png" alt="2"/)
})

test('escaped markers and bracket-like Markdown syntax stay plain text', () => {
  const html = render(String.raw`\[1] [1\] [[1]] ![1] [1]`, [source(1)])
  assert.equal([...html.matchAll(/class="citation"/g)].length, 1)
  assert.match(html, /^<p>\[1\] \[1\] \[\[1\]\] !\[1\] <a/)
  assert.equal(render('&lbrack;1&rbrack;'), '<p>[1]</p>')
})
