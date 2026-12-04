// astro-icon bundles its icon sets in this module but doesn't expose its types to the project.
declare module 'virtual:astro-icon' {
  import type { IconifyJSON } from '@iconify-json/ri'

  const iconSets: Record<string, IconifyJSON>
  export default iconSets
}
