// The forward proxy a sandboxed shell command reaches the network through.
// The sandbox's profile allows a command one outbound address, this proxy's
// port, and the proxy lets through only the sites on the sandbox's list.
// See docs/dev/stdlib/safe-bash.md, "The sandbox's network".

import { lookup } from "dns/promises";
import http from "http";
import net from "net";

/** A proxy for one list of sites. */
export type SandboxProxy = {
  /** The loopback port it listens on. */
  port: number;
  /** The sites it has refused since `sinceMs` (a `Date.now()` value),
   *  each once, in the order first refused. */
  blockedSince(sinceMs: number): string[];
  close(): Promise<void>;
};

/** What a test replaces: how a name becomes addresses, and which addresses
 *  are refused. Left out, the system resolver and `isPrivateAddress`. */
export type ProxySeams = {
  resolve?: (name: string) => Promise<string[]>;
  refusesAddress?: (address: string) => boolean;
};

const TLS_PORT = 443;
const HTTP_PORT = 80;
/** The longest first message the proxy waits for before giving up on it. */
const MAX_HELLO_BYTES = 16 * 1024;
/** How long a tunnel may stay silent before its first message. */
const HELLO_TIMEOUT_MS = 10_000;

/** One entry of a sandbox's list: a site, `*.site` for its subdomains, and
 *  an optional `:port` for a site on a port other than 80 and 443. */
type Entry = { name: string; subdomains: boolean; port: number | null };

function parseEntry(text: string): Entry {
  const trimmed = text.trim().toLowerCase();
  const colon = trimmed.lastIndexOf(":");
  const port = colon === -1 ? Number.NaN : Number(trimmed.slice(colon + 1));
  const named = Number.isInteger(port) ? trimmed.slice(0, colon) : trimmed;
  const subdomains = named.startsWith("*.");
  return {
    name: subdomains ? named.slice(2) : named,
    subdomains,
    port: Number.isInteger(port) ? port : null,
  };
}

/** Whether a sandbox whose list is `hosts` may reach `name` on `port`. An
 *  entry with no port covers 80 and 443; `*.site` covers the site's
 *  subdomains and not the site itself. */
export function hostAllowed(hosts: string[], name: string, port: number): boolean {
  const wanted = name.toLowerCase().replace(/\.$/, "");
  return hosts.map(parseEntry).some((entry) => {
    const named = entry.subdomains ? wanted.endsWith(`.${entry.name}`) : wanted === entry.name;
    const onPort =
      entry.port === null ? port === TLS_PORT || port === HTTP_PORT : port === entry.port;
    return named && entry.name !== "" && onPort;
  });
}

const PRIVATE_RANGES: { address: string; prefix: number; family: "ipv4" | "ipv6" }[] = [
  { address: "0.0.0.0", prefix: 8, family: "ipv4" },
  { address: "10.0.0.0", prefix: 8, family: "ipv4" },
  { address: "100.64.0.0", prefix: 10, family: "ipv4" },
  { address: "127.0.0.0", prefix: 8, family: "ipv4" },
  { address: "169.254.0.0", prefix: 16, family: "ipv4" },
  { address: "172.16.0.0", prefix: 12, family: "ipv4" },
  { address: "192.168.0.0", prefix: 16, family: "ipv4" },
  { address: "::", prefix: 127, family: "ipv6" },
  { address: "fc00::", prefix: 7, family: "ipv6" },
  { address: "fe80::", prefix: 10, family: "ipv6" },
];

function privateBlocks(): net.BlockList {
  const blocks = new net.BlockList();
  for (const range of PRIVATE_RANGES) {
    blocks.addSubnet(range.address, range.prefix, range.family);
  }
  return blocks;
}

const PRIVATE = privateBlocks();
const MAPPED_IPV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i;

/** Whether `address` is this computer or a private network: loopback, a
 *  link-local or private range, or one of those written as an IPv4 address
 *  inside an IPv6 one. Anything that is not an address counts as private,
 *  so a value the proxy cannot read is refused. */
export function isPrivateAddress(address: string): boolean {
  const mapped = MAPPED_IPV4.exec(address);
  const plain = mapped === null ? address : mapped[1];
  const family = net.isIP(plain);
  if (family === 0) return true;
  return PRIVATE.check(plain, family === 4 ? "ipv4" : "ipv6");
}

/** The site a TLS connection's first message asks for, read from its
 *  server-name field, which is sent in plain text. `"incomplete"` while
 *  the message is still arriving, and null when it is not a TLS first
 *  message or names no site. Nothing is decrypted. */
export function serverNameOf(hello: Buffer): string | "incomplete" | null {
  const RECORD_HEADER = 5;
  if (hello.length < RECORD_HEADER) return "incomplete";
  const HANDSHAKE = 0x16;
  if (hello[0] !== HANDSHAKE) return null;
  const recordLength = hello.readUInt16BE(3);
  if (hello.length < RECORD_HEADER + recordLength) {
    return hello.length >= MAX_HELLO_BYTES ? null : "incomplete";
  }
  return nameInClientHello(hello.subarray(RECORD_HEADER, RECORD_HEADER + recordLength));
}

/** The reader moves through a message one length-prefixed field at a
 *  time; null as soon as a field runs past the end. */
type Cursor = { bytes: Buffer; at: number };

function skip(cursor: Cursor, count: number): boolean {
  cursor.at += count;
  return cursor.at <= cursor.bytes.length;
}

function readLength(cursor: Cursor, size: 1 | 2): number | null {
  if (cursor.at + size > cursor.bytes.length) return null;
  const value = size === 1 ? cursor.bytes[cursor.at] : cursor.bytes.readUInt16BE(cursor.at);
  cursor.at += size;
  return value;
}

function skipField(cursor: Cursor, size: 1 | 2): boolean {
  const length = readLength(cursor, size);
  return length !== null && skip(cursor, length);
}

function nameInClientHello(handshake: Buffer): string | null {
  const CLIENT_HELLO = 0x01;
  const cursor: Cursor = { bytes: handshake, at: 0 };
  if (handshake.length === 0 || handshake[0] !== CLIENT_HELLO) return null;
  // Type and length, the version, then the random.
  const FIXED = 4 + 2 + 32;
  const ready =
    skip(cursor, FIXED) &&
    skipField(cursor, 1) && // session id
    skipField(cursor, 2) && // cipher suites
    skipField(cursor, 1); // compression methods
  if (!ready) return null;
  const extensionsLength = readLength(cursor, 2);
  if (extensionsLength === null) return null;
  const end = Math.min(cursor.at + extensionsLength, handshake.length);
  while (cursor.at + 4 <= end) {
    const type = handshake.readUInt16BE(cursor.at);
    const length = handshake.readUInt16BE(cursor.at + 2);
    const body = handshake.subarray(cursor.at + 4, cursor.at + 4 + length);
    const SERVER_NAME = 0;
    if (type === SERVER_NAME) return hostNameIn(body);
    cursor.at += 4 + length;
  }
  return null;
}

function hostNameIn(extension: Buffer): string | null {
  // A list length, then entries of: type (0 is a host name), length, name.
  const HOST_NAME = 0;
  const HEADER = 2 + 1 + 2;
  if (extension.length < HEADER || extension[2] !== HOST_NAME) return null;
  const length = extension.readUInt16BE(3);
  if (extension.length < HEADER + length) return null;
  return extension
    .subarray(HEADER, HEADER + length)
    .toString("ascii")
    .toLowerCase();
}

/** What the proxy tells a command it refused. Every client prints at
 *  least the status line, and curl, git and npm print the body. */
export function refusalText(site: string, hosts: string[]): string {
  return `The sandbox may not reach ${site}. Sites it may reach: ${hosts.join(", ") || "none"}.`;
}

type Blocked = { site: string; at: number };

async function systemAddresses(name: string): Promise<string[]> {
  const found = await lookup(name, { all: true });
  return found.map((each) => each.address);
}

/** The address to connect to for `name`, or null when it has none or any
 *  of its addresses is private. Every address is checked, and the proxy
 *  then connects to the one it checked, never to the name again: a name
 *  that answers with a public address and then a private one gets no
 *  second answer. */
async function safeAddress(name: string, seams: ProxySeams): Promise<string | null> {
  const resolve = seams.resolve ?? systemAddresses;
  const refuses = seams.refusesAddress ?? isPrivateAddress;
  try {
    const addresses = net.isIP(name) === 0 ? await resolve(name) : [name];
    return addresses.length > 0 && !addresses.some(refuses) ? addresses[0] : null;
  } catch {
    return null;
  }
}

function splitAuthority(authority: string, defaultPort: number): { name: string; port: number } {
  const bracketed = /^\[(.+)\](?::(\d+))?$/.exec(authority);
  if (bracketed !== null) {
    return {
      name: bracketed[1],
      port: bracketed[2] === undefined ? defaultPort : Number(bracketed[2]),
    };
  }
  const colon = authority.lastIndexOf(":");
  if (colon === -1) return { name: authority, port: defaultPort };
  return { name: authority.slice(0, colon), port: Number(authority.slice(colon + 1)) };
}

/** Starts a proxy for `hosts` on a loopback port the system picks. */
export async function startSandboxProxy(
  hosts: string[],
  seams: ProxySeams = {},
): Promise<SandboxProxy> {
  const blocked: Blocked[] = [];
  const open: net.Socket[] = [];
  const track = (socket: net.Socket): void => {
    open.push(socket);
    socket.on("close", () => {
      open.splice(open.indexOf(socket), 1);
    });
  };
  const block = (site: string): string => {
    blocked.push({ site, at: Date.now() });
    return refusalText(site, hosts);
  };

  /** The address for a request to `name:port`, or the refusal's words. */
  const admit = async (
    name: string,
    port: number,
  ): Promise<{ address: string } | { refusal: string }> => {
    if (!hostAllowed(hosts, name, port)) return { refusal: block(name) };
    const address = await safeAddress(name, seams);
    return address === null ? { refusal: block(name) } : { address };
  };

  const server = http.createServer((request, response) => {
    void forwardHttp({ request, response, admit, track });
  });
  server.on("connect", (request, client: net.Socket, head: Buffer) => {
    track(client);
    void tunnel({ authority: request.url ?? "", client, head, admit, block, track });
  });
  // The proxy must not keep a program alive that has nothing else to do.
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The sandbox proxy got no port.");
  }
  return {
    port: address.port,
    blockedSince: (sinceMs) => [
      ...new Set(blocked.filter((each) => each.at >= sinceMs).map((each) => each.site)),
    ],
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of [...open]) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

type Admit = (name: string, port: number) => Promise<{ address: string } | { refusal: string }>;

function refuseTunnel(client: net.Socket, refusal: string): void {
  client.end(
    `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(refusal)}\r\nConnection: close\r\n\r\n${refusal}`,
  );
}

/** A `CONNECT`: an encrypted connection to one site. The proxy answers
 *  that the tunnel is open, then reads the first message before any byte
 *  goes on to the site. Many sites share servers, and the command names
 *  the site it wants inside the tunnel, so a tunnel to a listed site
 *  could ask those servers for any site they also serve. The first
 *  message must name the same site the tunnel was opened for. */
async function tunnel(args: {
  authority: string;
  client: net.Socket;
  head: Buffer;
  admit: Admit;
  block: (site: string) => string;
  track: (socket: net.Socket) => void;
}): Promise<void> {
  const { client, admit, block, track } = args;
  client.on("error", () => client.destroy());
  const { name, port } = splitAuthority(args.authority, TLS_PORT);
  const admitted = await admit(name, port);
  if ("refusal" in admitted) {
    refuseTunnel(client, admitted.refusal);
    return;
  }
  client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  const hello = await firstMessage(client, args.head);
  if (hello === null || serverNameOf(hello) !== name.toLowerCase()) {
    block(name);
    client.destroy();
    return;
  }
  const upstream = net.connect(port, admitted.address);
  track(upstream);
  upstream.on("error", () => client.destroy());
  client.on("close", () => upstream.destroy());
  upstream.on("close", () => client.destroy());
  upstream.write(hello);
  client.pipe(upstream);
  upstream.pipe(client);
}

/** The tunnel's first message, whole, or null when it never arrives or
 *  is not a TLS first message. */
function firstMessage(client: net.Socket, head: Buffer): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let received = head;
    const finish = (answer: Buffer | null): void => {
      clearTimeout(timer);
      client.off("data", onData);
      client.off("close", onClose);
      client.pause();
      resolve(answer);
    };
    const check = (): void => {
      const name = serverNameOf(received);
      if (name !== "incomplete") finish(name === null ? null : received);
    };
    const onData = (chunk: Buffer): void => {
      received = Buffer.concat([received, chunk]);
      check();
    };
    const onClose = (): void => finish(null);
    const timer = setTimeout(() => finish(null), HELLO_TIMEOUT_MS);
    client.on("data", onData);
    client.on("close", onClose);
    check();
  });
}

/** A plain `http://` request, which names its site in its address. It is
 *  sent on with that site as its `Host`, whatever the command wrote
 *  there, so it cannot ask the site's server for another site. */
async function forwardHttp(args: {
  request: http.IncomingMessage;
  response: http.ServerResponse;
  admit: Admit;
  track: (socket: net.Socket) => void;
}): Promise<void> {
  const { request, response, admit } = args;
  const refuse = (text: string): void => {
    response.writeHead(403, { "Content-Type": "text/plain", Connection: "close" });
    response.end(text);
  };
  let target: URL;
  try {
    target = new URL(request.url ?? "");
  } catch {
    refuse("The sandbox's proxy takes requests with a whole address, such as http://example.com/.");
    return;
  }
  if (target.protocol !== "http:") {
    refuse("The sandbox's proxy forwards http requests, and https through CONNECT.");
    return;
  }
  const port = target.port === "" ? HTTP_PORT : Number(target.port);
  const admitted = await admit(target.hostname, port);
  if ("refusal" in admitted) {
    refuse(admitted.refusal);
    return;
  }
  const upstream = http.request(
    {
      host: admitted.address,
      port,
      method: request.method,
      path: `${target.pathname}${target.search}`,
      headers: { ...request.headers, host: target.host },
    },
    (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    },
  );
  upstream.on("socket", (socket) => args.track(socket));
  upstream.on("error", () => {
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
  request.pipe(upstream);
}

const proxies: Record<string, Promise<SandboxProxy>> = {};

/** The proxy for this list of sites, started on first use. One for each
 *  distinct list: a proxy cannot tell which command is calling, so each
 *  list has a port of its own, and a sandbox's profile allows only its
 *  list's. A list that changes is a new list with a new port, and a
 *  command already running keeps the one it started with. */
export function sandboxProxyFor(hosts: string[]): Promise<SandboxProxy> {
  const key = JSON.stringify([...new Set(hosts.map((host) => host.trim().toLowerCase()))].sort());
  proxies[key] ??= startSandboxProxy(hosts);
  return proxies[key];
}
