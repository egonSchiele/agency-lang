export function sayThenThrow(printed, thrown) {
  console.log(printed);
  throw new Error(thrown);
}
