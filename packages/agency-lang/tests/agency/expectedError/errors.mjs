export function boom(message) {
  throw new Error(message);
}

export function quit(message) {
  console.error(message);
  process.exit(9);
}
