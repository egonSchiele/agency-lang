// Where a handler was told an interrupt came from, as one line. The
// address and the connection's id differ on every run of the test, so
// each is checked here and written as a fixed word.
export function describeSource(interrupt, address) {
  const from = interrupt.from;
  if (from === undefined || from === null) {
    return "this program's own code";
  }
  const where = from.address === address ? "<address>" : `another address (${from.address})`;
  const connection = /^conn-[0-9a-f]{12}$/.test(from.connection ?? "")
    ? "<connection>"
    : `not a connection id (${from.connection})`;
  const via = from.via.length > 0 ? `, via ${from.via.join(", ")}` : "";
  return `${from.name} (${where}, groups [${from.groups.join(", ")}], ${connection}${via})`;
}
