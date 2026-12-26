/** Glob with `*` (no slash) and `**` (any depth), anchored. */
export function globToRegExp(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'
      i += glob[i + 2] === '/' ? 2 : 1
    } else if (c === '*') re += '[^/]*'
    else if ('\\^$+?.()|{}[]'.includes(c)) re += `\\${c}`
    else re += c
  }
  return new RegExp(`^${re}$`)
}

export function specificity(glob) {
  const star = glob.indexOf('*')
  const prefix = star < 0 ? glob.length + 10_000 : star
  return prefix * 1000 + glob.replace(/\*/g, '').length
}
