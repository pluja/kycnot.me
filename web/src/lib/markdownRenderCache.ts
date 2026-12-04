import { LruByteCache } from './lruByteCache'

export type MarkdownRenderOptions = { allowImages?: boolean; allowRawHtml?: boolean; linkRel?: string[] }

type RenderMarkdown = (md: string, options: MarkdownRenderOptions) => Promise<string>

// All public Markdown on the site (comments, events, descriptions) fits in this budget once rendered.
const MAX_TOTAL_BYTES = 16 * 1024 * 1024
const MAX_ENTRY_BYTES = 256 * 1024
// Rough cost of the map entry and its wrapper object, so many short comments still stay within the budget.
const ENTRY_OVERHEAD_BYTES = 200

// cacheMarkdownRenders keys each render on the exact Markdown and every option, so an edited text or another option
// set is a new entry and a stored render is never out of date. A failed render is not stored.
export function cacheMarkdownRenders(render: RenderMarkdown): RenderMarkdown {
  const rendered = new LruByteCache<string>(MAX_TOTAL_BYTES, MAX_ENTRY_BYTES)
  return async (md, options) => {
    const key = renderKey(md, options)
    const cached = rendered.get(key)
    if (cached !== undefined) return cached
    const html = await render(md, options)
    // JavaScript strings take two bytes per UTF-16 code unit.
    rendered.set(key, html, (key.length + html.length) * 2 + ENTRY_OVERHEAD_BYTES)
    return html
  }
}

function renderKey(
  md: string,
  { allowImages = false, allowRawHtml = false, linkRel = [] }: MarkdownRenderOptions
) {
  return JSON.stringify([allowImages, allowRawHtml, linkRel, md])
}
