// The forward proxy a sandboxed shell command reaches the network through.
// The sandbox's profile allows a command one outbound address, this proxy's
// port, and the proxy lets through only the sites on the sandbox's list.
// See docs/dev/runtime/host.md, "The network and local ports".

import { lookup } from "dns/promises";
import http from "http";
import https from "https";
import net from "net";
import { pipeline } from "stream";

/** A proxy for one list of sites. */
export type SandboxProxy = {
  /** The loopback port it listens on. */
  port: number;
  /** The sites it has refused since `sinceMs` (a `Date.now()` value)
   *  because they are not on the list, each once, in the order first
   *  refused. A listed site it could not reach is never here. */
  blockedSince(sinceMs: number): string[];
  /** The same, for one command: the sites refused to requests that
   *  carried `caller`, the name `proxyAddress` put in the proxy's address
   *  for that command. Every sandbox with the same list shares a proxy,
   *  so without the name a command would be told of a site another chat's
   *  command was refused. A request that carried no name, from a tool
   *  that drops it, counts for every command running at the time. */
  blockedFor(args: { caller: string; sinceMs: number }): string[];
  close(): Promise<void>;
};

/** The proxy's address as a command is given it, with the command's name
 *  for this run in it. Tools send the name back with each request, as the
 *  user of a proxy that asks who is calling. It tells commands apart and
 *  guards nothing. The password is filler: Node's `fetch` and pip send
 *  the name only when the address has one (measured). */
export function proxyAddress(args: { port: number; caller: string }): string {
  return `http://${args.caller}:x@127.0.0.1:${args.port}`;
}

/** The name a request carries from `proxyAddress`, or null when it
 *  carries none. */
function callerOf(request: http.IncomingMessage): string | null {
  const header = request.headers["proxy-authorization"];
  const encoded = typeof header === "string" ? /^Basic (.+)$/i.exec(header) : null;
  if (encoded === null) return null;
  const name = Buffer.from(encoded[1], "base64").toString("utf8").split(":")[0];
  return name === "" ? null : name;
}

/** What a test replaces: how a name becomes addresses, and which addresses
 *  are refused. Left out, the system resolver and `isPrivateAddress`. */
export type ProxySeams = {
  resolve?: (name: string) => Promise<string[]>;
  refusesAddress?: (address: string) => boolean;
  /** Where the proxy makes its own https requests, and the certificate
   *  it trusts there: a test's server on loopback. Left out, port 443 and
   *  the certificates Node trusts. */
  tlsPort?: number;
  ca?: string;
};

const TLS_PORT = 443;
const HTTP_PORT = 80;
/** The longest first message the proxy waits for before giving up on it. */
const MAX_HELLO_BYTES = 16 * 1024;
/** How long a tunnel may stay silent before its first message. */
const HELLO_TIMEOUT_MS = 10_000;
/** The first byte of a TLS first message: a handshake record. */
const TLS_HANDSHAKE = 0x16;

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

/** A site's name as the list and a TLS first message write it: lower
 *  case, without the final dot an address may end in. */
function siteName(name: string): string {
  return name.toLowerCase().replace(/\.$/, "");
}

/** Whether a sandbox whose list is `hosts` may reach `name` on `port`. An
 *  entry with no port covers 80 and 443; `*.site` covers the site's
 *  subdomains and not the site itself. */
export function hostAllowed(hosts: string[], name: string, port: number): boolean {
  const wanted = siteName(name);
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
  if (hello.length > 0 && hello[0] !== TLS_HANDSHAKE) return null;
  if (hello.length < RECORD_HEADER) return "incomplete";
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

/** What the proxy tells a command that asked for a site not on the list.
 *  Every client prints at least the status line, and curl, git and npm
 *  print the body. */
export function refusalText(site: string, hosts: string[]): string {
  return `The sandbox may not reach ${site}. Sites it may reach: ${hosts.join(", ") || "none"}.`;
}

/** Why the proxy did not reach a site that is on the list. Neither is the
 *  list's doing, so neither is recorded as a blocked site: the person
 *  adding the site again would change nothing. */
type Unreachable = "noAddress" | "privateAddress";

/** What a command is told for each. */
export function unreachableText(site: string, why: Unreachable): string {
  return why === "noAddress"
    ? `The sandbox's proxy found no address for ${site}. The site is on the sandbox's list. The name did not resolve, which is what being offline looks like.`
    : `${site} is on the sandbox's list, but its address is on this computer or a private network, which the sandbox's proxy never reaches.`;
}

/** What a command is told when the proxy's own https request to a listed
 *  site failed. The command asked for `http://`, so nothing else it sees
 *  mentions https: a site that serves only http, or a certificate the
 *  proxy does not trust, would otherwise be an empty failure. */
export function httpsFailedText(site: string, error: Error): string {
  // Node adds advice after a semicolon ("try running Node.js with
  // --use-system-ca"), which is for whoever runs Node, not the command.
  const why = error.message.split(";")[0];
  return (
    `The sandbox's proxy asks ${site} over https, and that failed: ${why}. ` +
    `The site is on the sandbox's list. One that serves only http can be listed as ${site}:80.`
  );
}

/** What a command is told when it sends something other than https
 *  through a tunnel, as Node's `fetch` does for an `http://` address. */
export const TUNNEL_NEEDS_TLS =
  "The sandbox's proxy carries only https through a tunnel. Use the site's https address, or a tool that sends plain http to the proxy itself, such as curl.";

type Blocked = { site: string; at: number; caller: string | null };

/** Each site once, in the order first refused. */
function sitesOf(blocked: Blocked[]): string[] {
  return [...new Set(blocked.map((each) => each.site))];
}

/** What a blocked site is recorded as when its name is not one a site
 *  can have. */
export const UNREADABLE_SITE = "a site with an unreadable name";

const SITE_NAME = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

/** The name a blocked site is recorded under. A command chooses the name
 *  it asks for, and the one inside a TLS first message can hold any
 *  bytes: a line break, a terminal's color codes, a sentence. The name is
 *  shown to a person and read by a model as the sandbox's own words, so
 *  only one with the shape of a site's name, or an address, is kept. */
function recordedName(name: string): string {
  const site = siteName(name);
  return SITE_NAME.test(site) || net.isIP(site) !== 0 ? site : UNREADABLE_SITE;
}

async function systemAddresses(name: string): Promise<string[]> {
  const found = await lookup(name, { all: true });
  return found.map((each) => each.address);
}

/** The address to connect to for `name`, or why there is none: it has no
 *  address, or one of its addresses is private. Every address is checked,
 *  and the proxy then connects to the one it checked, never to the name
 *  again: a name that answers with a public address and then a private
 *  one gets no second answer. */
async function safeAddress(
  name: string,
  seams: ProxySeams,
): Promise<{ address: string } | { unreachable: Unreachable }> {
  const resolve = seams.resolve ?? systemAddresses;
  const refuses = seams.refusesAddress ?? isPrivateAddress;
  let addresses: string[];
  try {
    addresses = net.isIP(name) === 0 ? await resolve(name) : [name];
  } catch {
    return { unreachable: "noAddress" };
  }
  if (addresses.length === 0) return { unreachable: "noAddress" };
  return addresses.some(refuses) ? { unreachable: "privateAddress" } : { address: addresses[0] };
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
  // A connection that is kept open carries many requests, and each one
  // names its socket again: it is tracked once.
  const track = (socket: net.Socket): void => {
    if (open.includes(socket)) return;
    open.push(socket);
    socket.on("close", () => {
      open.splice(open.indexOf(socket), 1);
    });
  };
  /** Whether `name:port` is on the list. One that is not is recorded as
   *  blocked, here and nowhere else: this is the only refusal the person
   *  can lift by adding a site. */
  const listed: Listed = (name, port, caller) => {
    const allowed = hostAllowed(hosts, name, port);
    if (!allowed) blocked.push({ site: recordedName(name), at: Date.now(), caller });
    return allowed;
  };

  /** The address for a request to `name:port`, or the refusal to send. */
  const admit: Admit = async (name, port, caller) => {
    if (!listed(name, port, caller)) return { refusal: refusalText(name, hosts), status: 403 };
    const found = await safeAddress(name, seams);
    if ("address" in found) return found;
    return {
      refusal: unreachableText(name, found.unreachable),
      status: found.unreachable === "noAddress" ? 502 : 403,
    };
  };

  const server = http.createServer((request, response) => {
    // Nothing a request does may end the program the proxy runs in.
    forwardHttp({ request, response, admit, track, seams, hosts }).catch(() => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
  });
  server.on("connect", (request, client: net.Socket, head: Buffer) => {
    track(client);
    const caller = callerOf(request);
    tunnel({ authority: request.url ?? "", client, head, admit, listed, track, caller }).catch(() =>
      client.destroy(),
    );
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
    blockedSince: (sinceMs) => sitesOf(blocked.filter((each) => each.at >= sinceMs)),
    blockedFor: ({ caller, sinceMs }) =>
      sitesOf(
        blocked.filter(
          (each) => each.at >= sinceMs && (each.caller === null || each.caller === caller),
        ),
      ),
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of [...open]) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

type Refusal = { refusal: string; status: 403 | 502 };

/** `caller` is the command the request came from (`callerOf`). */
type Admit = (
  name: string,
  port: number,
  caller: string | null,
) => Promise<{ address: string } | Refusal>;

type Listed = (name: string, port: number, caller: string | null) => boolean;

const STATUS_WORDS = { 403: "Forbidden", 502: "Bad Gateway" };

/** Ends `client` with a refusal as an HTTP answer. */
function refuseTunnel(client: net.Socket, { refusal, status }: Refusal): void {
  client.end(
    `HTTP/1.1 ${status} ${STATUS_WORDS[status]}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(refusal)}\r\nConnection: close\r\n\r\n${refusal}`,
  );
}

/** A `CONNECT`: an encrypted connection to one site. The proxy answers
 *  that the tunnel is open, then reads the first message before any byte
 *  goes on to the site. Many sites share servers, and the command names
 *  the site it wants inside the tunnel, so a tunnel to a listed site
 *  could ask those servers for any site they also serve. The first
 *  message must name the same site the tunnel was opened for.
 *
 *  A tunnel that asks for another site is closed, and that other site is
 *  recorded as blocked when it is not on the list. A client that leaves,
 *  or sends nothing, records nothing: no site was refused. */
async function tunnel(args: {
  authority: string;
  client: net.Socket;
  head: Buffer;
  admit: Admit;
  listed: Listed;
  track: (socket: net.Socket) => void;
  caller: string | null;
}): Promise<void> {
  const { client, admit, listed, track, caller } = args;
  client.on("error", () => client.destroy());
  const { name, port } = splitAuthority(args.authority, TLS_PORT);
  const admitted = await admit(name, port, caller);
  if ("refusal" in admitted) {
    refuseTunnel(client, admitted);
    return;
  }
  client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  const hello = await firstMessage(client, args.head);
  if (hello === null) {
    client.destroy();
    return;
  }
  if (hello[0] !== TLS_HANDSHAKE) {
    // The tunnel is open, so this is read as the site's own answer.
    refuseTunnel(client, { refusal: TUNNEL_NEEDS_TLS, status: 403 });
    return;
  }
  const asked = serverNameOf(hello);
  if (asked !== siteName(name)) {
    if (typeof asked === "string" && asked !== "incomplete") listed(asked, port, caller);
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

/** The tunnel's first message: a whole TLS first message, or whatever
 *  else the client sent first. Null when the client left or stayed silent
 *  before sending one. */
function firstMessage(client: net.Socket, head: Buffer): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let received = head;
    const finish = (answer: Buffer | null): void => {
      clearTimeout(timer);
      client.off("data", onData);
      client.off("close", onGone);
      client.off("end", onGone);
      client.pause();
      resolve(answer);
    };
    const check = (): void => {
      if (received.length > 0 && serverNameOf(received) !== "incomplete") finish(received);
    };
    const onData = (chunk: Buffer): void => {
      received = Buffer.concat([received, chunk]);
      check();
    };
    // `end` as well as `close`: the server's sockets stay half open, so a
    // client that goes away ends its side and `close` never comes.
    const onGone = (): void => finish(null);
    const timer = setTimeout(onGone, HELLO_TIMEOUT_MS);
    client.on("data", onData);
    client.on("close", onGone);
    client.on("end", onGone);
    check();
  });
}

/** A plain `http://` request, which names its site in its address. It is
 *  sent on with that site as its `Host`, whatever the command wrote
 *  there, so it cannot ask the site's server for another site.
 *
 *  A request to port 80 is made over https, to port 443: the proxy opens
 *  the connection and checks the site's certificate itself. That is how
 *  a tool that cannot check a certificate inside the sandbox, as pnpm 12
 *  cannot without the Mac's certificate service, still reaches a listed
 *  site: it asks over plain http, and nothing leaves this computer
 *  unencrypted. A site listed with a port of its own is asked over plain
 *  http on that port, as written. */
async function forwardHttp(args: {
  request: http.IncomingMessage;
  response: http.ServerResponse;
  admit: Admit;
  track: (socket: net.Socket) => void;
  seams: ProxySeams;
  hosts: string[];
}): Promise<void> {
  const { request, response, admit } = args;
  const refuse = (text: string, status: 403 | 502 = 403): void => {
    response.writeHead(status, { "Content-Type": "text/plain", Connection: "close" });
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
  const admitted = await admit(target.hostname, port, callerOf(request));
  if ("refusal" in admitted) {
    refuse(admitted.refusal, admitted.status);
    return;
  }
  // Over https only when the list allows the site on 443 as well. An
  // entry `name:80` allows port 80 alone, and is asked there as written.
  const overHttps = port === HTTP_PORT && hostAllowed(args.hosts, target.hostname, TLS_PORT);
  const answerWith = (answer: http.IncomingMessage): void => {
    response.writeHead(answer.statusCode ?? 502, answer.headers);
    // `pipeline` and not `pipe`: it destroys both sides when either
    // fails, so an answer the site cuts short ends the command's
    // connection, and a command that leaves stops the download.
    pipeline(answer, response, () => undefined);
  };
  const sent = {
    host: admitted.address,
    method: request.method,
    path: `${target.pathname}${target.search}`,
  };
  const upstream = overHttps
    ? https.request(
        {
          ...sent,
          port: args.seams.tlsPort ?? TLS_PORT,
          // The address was checked, so it is what the proxy connects to.
          // The site's name is still what the certificate must be for.
          // An address has no name: Node refuses one as a server name,
          // and checks the certificate against the address when there is
          // none.
          ...(net.isIP(target.hostname) === 0 ? { servername: target.hostname } : {}),
          ca: args.seams.ca,
          headers: { ...withoutCaller(request.headers), host: target.hostname },
        },
        answerWith,
      )
    : http.request(
        { ...sent, port, headers: { ...withoutCaller(request.headers), host: target.host } },
        answerWith,
      );
  upstream.on("socket", (socket) => args.track(socket));
  upstream.on("error", (error) => {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    refuse(overHttps ? httpsFailedText(target.hostname, error) : "", 502);
  });
  pipeline(request, upstream, () => undefined);
}

/** A request's headers without the command's name for the proxy, which
 *  is for the proxy and never sent on to a site. */
function withoutCaller(headers: http.IncomingHttpHeaders): http.IncomingHttpHeaders {
  const { "proxy-authorization": _caller, ...rest } = headers;
  return rest;
}

const proxies: Record<string, Promise<SandboxProxy>> = {};

/** The proxy for this list of sites, started on first use. One for each
 *  distinct list: a proxy cannot tell which command is calling, so each
 *  list has a port of its own, and a sandbox's profile allows only its
 *  list's. A list that changes is a new list with a new port, and a
 *  command already running keeps the one it started with. `start` is
 *  for a test, which passes one that fails. */
export function sandboxProxyFor(
  hosts: string[],
  start: (hosts: string[]) => Promise<SandboxProxy> = startSandboxProxy,
): Promise<SandboxProxy> {
  const key = JSON.stringify([...new Set(hosts.map((host) => host.trim().toLowerCase()))].sort());
  if (!(key in proxies)) {
    const starting = start(hosts);
    proxies[key] = starting;
    // A start that failed is not kept, so the next command tries again.
    starting.catch(() => {
      if (proxies[key] === starting) delete proxies[key];
    });
  }
  return proxies[key];
}
