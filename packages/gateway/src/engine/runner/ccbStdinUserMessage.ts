export function buildCcbStdinUserMessage<T>(content: T) {
  return {
    type: 'user',
    message: {
      role: 'user',
      content,
    },
  }
}
