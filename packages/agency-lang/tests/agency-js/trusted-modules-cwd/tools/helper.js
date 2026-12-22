// Host TypeScript: a trusted tool may import it, and sandboxed code may not.
export function shout(text) {
  return `${text.toUpperCase()}!`;
}
