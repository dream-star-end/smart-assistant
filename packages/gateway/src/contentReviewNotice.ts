// Appeal parsing stays local to the review runtime; the moderation API only
// needs the strike threshold and the notice rendered from the committed count.
export { CONTENT_REVIEW_STRIKE_LIMIT, shouldBanForStrikes, violationInbox } from './contracts/contentStrike.js'

const APPEAL_MARKER = /<!--\s*oc-appeal:(\d+)\s*-->/

export function appealStrikeId(body: string): string | null {
  const match = APPEAL_MARKER.exec(body)
  return match?.[1] ?? null
}
