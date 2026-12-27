// No fallback implementation or ambient file lookup. Only a verified, sealed
// generation can populate the slot. A missing loader must not activate code.
throw new Error('turn generations require a verified container slot')
export {}
