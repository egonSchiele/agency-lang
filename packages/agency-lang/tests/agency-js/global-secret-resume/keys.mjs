// A TypeScript function that hands its argument straight back. Agency
// cannot follow a value through it, so what it returns has no mark.
export function sameValue(value) {
  return value;
}
