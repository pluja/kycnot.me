import assert from 'node:assert/strict'
import { test } from 'node:test'

import { cacheMarkdownRenders, type MarkdownRenderOptions } from './markdownRenderCache'

function countingRenderer() {
  const calls: [string, MarkdownRenderOptions][] = []
  const render = cacheMarkdownRenders((md, options) => {
    calls.push([md, options])
    return Promise.resolve(`<p>${md}|${JSON.stringify(options)}</p>`)
  })
  return { render, calls }
}

void test('renders the same text with the same options once', async () => {
  const { render, calls } = countingRenderer()
  const first = await render('hello', { linkRel: ['nofollow'] })
  const second = await render('hello', { linkRel: ['nofollow'] })
  assert.equal(second, first)
  assert.equal(calls.length, 1)
})

void test('renders edited text again', async () => {
  const { render, calls } = countingRenderer()
  await render('hello', {})
  const edited = await render('hello!', {})
  assert.equal(edited, '<p>hello!|{}</p>')
  assert.equal(calls.length, 2)
})

void test('never shares a render between different options', async () => {
  const { render, calls } = countingRenderer()
  const variants: MarkdownRenderOptions[] = [
    {},
    { allowImages: true },
    { allowRawHtml: true },
    { linkRel: ['ugc'] },
    { linkRel: ['ugc', 'nofollow'] },
    { linkRel: ['nofollow', 'ugc'] },
  ]
  for (const options of variants) {
    assert.equal(await render('same text', options), `<p>same text|${JSON.stringify(options)}</p>`)
  }
  assert.equal(calls.length, variants.length)
})

void test('treats unset options like their defaults, as the renderer does', async () => {
  const { render, calls } = countingRenderer()
  await render('text', {})
  await render('text', { allowImages: false, allowRawHtml: false, linkRel: [] })
  assert.equal(calls.length, 1)
})

void test('does not keep a failed render', async () => {
  let attempts = 0
  const render = cacheMarkdownRenders(() => {
    attempts += 1
    return attempts === 1 ? Promise.reject(new Error('boom')) : Promise.resolve('<p>ok</p>')
  })
  await assert.rejects(render('text', {}), /boom/)
  assert.equal(await render('text', {}), '<p>ok</p>')
  assert.equal(attempts, 2)
})
