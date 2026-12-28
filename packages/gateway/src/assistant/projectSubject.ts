// Only a user-supplied subject may disambiguate two live items. Match it
// locally, not against ticket bodies, conversation excerpts or file contents.
const token = /[a-z0-9]/i

export function singleSubject(text: string) {
  const value = text.normalize('NFKC').trim().toLowerCase()
  if (value.length < 2 || value.length > 40 || !/^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u.test(value)) return
  if (/(?:和|与|及|或)那|还有|以及|分别|所有|全部|两[个张份段]|\b(?:and|or)\b/iu.test(value)) return
  return value
}

export function subjectIn(subject: string, name: string) {
  const value = name.normalize('NFKC').toLowerCase()
  for (let i = value.indexOf(subject); i !== -1; i = value.indexOf(subject, i + 1)) {
    // Don't turn "v1" into "v10" or "v1.2", or "api" into "rapid".
    if (token.test(subject[0]!) && token.test(value.charAt(i - 1))) continue
    const rest = value.slice(i + subject.length)
    if (token.test(subject.at(-1)!) && /^(?:[a-z0-9]|\.\d)/.test(rest)) continue
    return true
  }
  return false
}
