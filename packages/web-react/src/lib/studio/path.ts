// OCV5-593 /studio routes. The studio is its own full-page surface (like /desktop/enroll), so the
// chat workspace router never mirrors over these paths.

export const STUDIO_PAGES = [
  'brief',
  'image',
  'board',
  'timeline',
  'review',
  'voice',
  'music',
  'final',
] as const
export type StudioPage = (typeof STUDIO_PAGES)[number]

export type StudioRoute =
  | { kind: 'home' }
  /** `shot` selects one shot on the review page (`?shot=<id>`). */
  | { kind: 'project'; id: string; page: StudioPage; shot?: string; film?: true }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function isStudioPath(pathname: string): boolean {
  return pathname === '/studio' || pathname.startsWith('/studio/')
}

/** null → not a studio URL, or an unknown one (the app shows its own not-found state). */
export function parseStudioPath(pathname: string, search = ''): StudioRoute | null {
  if (!isStudioPath(pathname)) return null
  const parts = pathname.split('/').filter(Boolean)
  if (parts.length === 1) return { kind: 'home' }
  if (parts[1] !== 'p' || !parts[2] || !UUID.test(parts[2]) || parts.length > 4) return null
  const page = (parts[3] ?? 'board') as StudioPage
  if (!STUDIO_PAGES.includes(page)) return null
  const query = new URLSearchParams(search)
  if (page === 'board' && query.get('view') === 'film') return { kind: 'project', id: parts[2], page, film: true }
  const shot = query.get('shot')
  return shot && UUID.test(shot)
    ? { kind: 'project', id: parts[2], page, shot }
    : { kind: 'project', id: parts[2], page }
}

export function studioHref(route: StudioRoute): string {
  if (route.kind === 'home') return '/studio'
  const base =
    route.page === 'board' ? `/studio/p/${route.id}` : `/studio/p/${route.id}/${route.page}`
  if (route.page === 'board' && route.film) return `${base}?view=film`
  return route.shot ? `${base}?shot=${route.shot}` : base
}
