import { currencyDisplayMetadata, FALLBACK_ICON } from './currencyMapping'
import { currencyIconId } from './swapCurrencyList'

import type { IconifyJSON } from '@iconify-json/ri'

// CURRENCY_ICON_NAMES lists every icon a currency option can show, so the sprite covers any list the dropdowns
// are later swapped to.
export const CURRENCY_ICON_NAMES = [
  ...new Set([...Object.values(currencyDisplayMetadata).map((meta) => meta.icon), FALLBACK_ICON]),
]

// Iconify's default size for icons and sets that leave it out.
const DEFAULT_ICON_SIZE = 16

// buildCurrencySprite reads the icon data directly instead of rendering <Icon>. astro-icon counts every <Icon> per
// request and only the first one of a name writes its <symbol>, so a sprite <Icon> could take the symbol that the
// other coin icons on the page point at.
export function buildCurrencySprite(iconSets: Record<string, IconifyJSON>): string {
  return CURRENCY_ICON_NAMES.map((iconName) => {
    const [prefix = '', name = ''] = iconName.split(':')
    const iconSet = iconSets[prefix]
    const icon = iconSet?.icons[name]
    if (!iconSet || !icon) throw new Error(`Currency icon ${iconName} is missing from the bundled icon sets`)
    if (icon.rotate || icon.hFlip || icon.vFlip) {
      throw new Error(`Currency icon ${iconName} needs a transform`)
    }
    const viewBox = [
      icon.left ?? iconSet.left ?? 0,
      icon.top ?? iconSet.top ?? 0,
      icon.width ?? iconSet.width ?? DEFAULT_ICON_SIZE,
      icon.height ?? iconSet.height ?? DEFAULT_ICON_SIZE,
    ].join(' ')
    return `<symbol id="${currencyIconId(iconName)}" viewBox="${viewBox}">${icon.body}</symbol>`
  }).join('')
}
