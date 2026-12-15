// The sandbox's proxy, against servers on loopback. The proxy refuses
// loopback, so each test stands a name in for it (`resolve`) and lets that
// one address through (`refusesAddress`), which is what the seams are for.

import http from "http";
import net, { type AddressInfo } from "net";
import tls from "tls";
import { afterEach, describe, expect, it } from "vitest";
import {
  hostAllowed,
  isPrivateAddress,
  refusalText,
  sandboxProxyFor,
  serverNameOf,
  startSandboxProxy,
  TUNNEL_NEEDS_TLS,
  unreachableText,
  type ProxySeams,
  type SandboxProxy,
} from "./sandboxProxy.js";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const LOOPBACK: ProxySeams = { resolve: async () => ["127.0.0.1"], refusesAddress: () => false };

async function proxyFor(hosts: string[], seams: ProxySeams = LOOPBACK): Promise<SandboxProxy> {
  const proxy = await startSandboxProxy(hosts, seams);
  closers.push(() => proxy.close());
  return proxy;
}

function listening(server: net.Server): Promise<number> {
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

/** A server that keeps what it is sent and never answers: the far end of
 *  a tunnel, which sees a first message only when the proxy let it on. */
async function recordingServer(): Promise<{ port: number; received: () => Buffer }> {
  let received = Buffer.alloc(0);
  const sockets: net.Socket[] = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
    });
    socket.on("error", () => undefined);
  });
  closers.push(() => sockets.forEach((socket) => socket.destroy()));
  return { port: await listening(server), received: () => received };
}

type Tunnel = { status: string; body: string; socket: net.Socket };

/** Sends `CONNECT authority` and answers with the proxy's reply. */
function connect(proxyPort: number, authority: string): Promise<Tunnel> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, "127.0.0.1");
    closers.push(() => {
      socket.destroy();
    });
    let text = "";
    const onData = (chunk: Buffer): void => {
      text += chunk.toString("latin1");
      const end = text.indexOf("\r\n\r\n");
      if (end === -1) return;
      const status = text.slice(0, text.indexOf("\r\n"));
      if (status.includes(" 200 ")) {
        socket.off("data", onData);
        resolve({ status, body: "", socket });
      }
    };
    socket.on("data", onData);
    socket.on("close", () =>
      resolve({
        status: text.slice(0, text.indexOf("\r\n")),
        body: text.split("\r\n\r\n")[1] ?? "",
        socket,
      }),
    );
    socket.on("error", reject);
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
  });
}

/** Starts a TLS connection that asks for `servername` inside `tunnel`. */
function askFor(tunnel: Tunnel, servername: string): tls.TLSSocket {
  const secure = tls.connect({ socket: tunnel.socket, servername, rejectUnauthorized: false });
  secure.on("error", () => undefined);
  return secure;
}

function closed(socket: net.Socket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.destroyed) resolve();
    else socket.once("close", () => resolve());
  });
}

async function until(holds: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !holds(); tries++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function get(proxyPort: number, url: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = http.request(
      { host: "127.0.0.1", port: proxyPort, path: url, headers, agent: false },
      (response) => {
        let body = "";
        response.on("data", (chunk: Buffer) => (body += chunk.toString()));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    request.on("error", reject);
    request.end();
  });
}

describe("hostAllowed", () => {
  const hosts = ["registry.npmjs.org", "*.pythonhosted.org", "internal.test:8443"];

  it("passes a listed name on 443 and 80, whatever its case or final dot", () => {
    expect(hostAllowed(hosts, "registry.npmjs.org", 443)).toBe(true);
    expect(hostAllowed(hosts, "Registry.NPMJS.org.", 80)).toBe(true);
  });

  it("refuses a listed name on any other port", () => {
    expect(hostAllowed(hosts, "registry.npmjs.org", 22)).toBe(false);
  });

  it("refuses a name that only ends or starts like a listed one", () => {
    expect(hostAllowed(hosts, "evilregistry.npmjs.org", 443)).toBe(false);
    expect(hostAllowed(hosts, "registry.npmjs.org.evil.test", 443)).toBe(false);
    expect(hostAllowed(hosts, "npmjs.org", 443)).toBe(false);
  });

  it("passes the subdomains of a starred entry, and not the name itself", () => {
    expect(hostAllowed(hosts, "files.pythonhosted.org", 443)).toBe(true);
    expect(hostAllowed(hosts, "a.b.pythonhosted.org", 443)).toBe(true);
    expect(hostAllowed(hosts, "pythonhosted.org", 443)).toBe(false);
    expect(hostAllowed(hosts, "notpythonhosted.org", 443)).toBe(false);
  });

  it("passes an entry with a port on that port only", () => {
    expect(hostAllowed(hosts, "internal.test", 8443)).toBe(true);
    expect(hostAllowed(hosts, "internal.test", 443)).toBe(false);
  });

  it("refuses everything for an empty list or an empty entry", () => {
    expect(hostAllowed([], "example.com", 443)).toBe(false);
    expect(hostAllowed(["", "*."], "example.com", 443)).toBe(false);
  });
});

describe("isPrivateAddress", () => {
  it.each([
    "127.0.0.1",
    "127.8.8.8",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "::",
    "fe80::1",
    "fd00::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "not an address",
  ])("refuses %s", (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each(["93.184.216.34", "172.32.0.1", "8.8.8.8", "2606:4700::1", "::ffff:8.8.8.8"])(
    "lets %s through",
    (address) => {
      expect(isPrivateAddress(address)).toBe(false);
    },
  );
});

describe("serverNameOf", () => {
  /** The first message a real TLS client sends when it asks for `servername`. */
  async function helloFor(servername: string): Promise<Buffer> {
    const far = await recordingServer();
    const socket = net.connect(far.port, "127.0.0.1");
    closers.push(() => {
      socket.destroy();
    });
    askFor({ status: "", body: "", socket }, servername);
    await until(() => serverNameOf(far.received()) !== "incomplete");
    return far.received();
  }

  it("reads the site a real first message asks for", async () => {
    expect(serverNameOf(await helloFor("registry.npmjs.org"))).toBe("registry.npmjs.org");
  });

  it("waits for a message that has not all arrived", async () => {
    const hello = await helloFor("example.com");
    expect(serverNameOf(hello.subarray(0, 3))).toBe("incomplete");
    expect(serverNameOf(hello.subarray(0, hello.length - 1))).toBe("incomplete");
  });

  it("answers null for anything that is not a TLS first message", () => {
    expect(serverNameOf(Buffer.from("GET / HTTP/1.1\r\nHost: example.com\r\n\r\n"))).toBeNull();
  });

  it("answers null for a first message cut off inside its fields", async () => {
    const hello = await helloFor("example.com");
    // The record says it is complete and holds only the start of the message.
    const cut = Buffer.from(hello.subarray(0, 60));
    cut.writeUInt16BE(cut.length - 5, 3);
    expect(serverNameOf(cut)).toBeNull();
  });
});

describe("the proxy, for https", () => {
  it("sends a listed site's first message on to the site", async () => {
    const far = await recordingServer();
    const proxy = await proxyFor([`registry.test:${far.port}`]);
    const tunnel = await connect(proxy.port, `registry.test:${far.port}`);
    expect(tunnel.status).toContain("200");
    askFor(tunnel, "registry.test");
    await until(() => far.received().length > 0);
    expect(serverNameOf(far.received())).toBe("registry.test");
    expect(proxy.blockedSince(0)).toEqual([]);
  });

  it("refuses a site that is not on the list, by name, and records it", async () => {
    const proxy = await proxyFor(["registry.test"]);
    const startedAt = Date.now();
    const tunnel = await connect(proxy.port, "api.github.com:443");
    expect(tunnel.status).toContain("403");
    expect(tunnel.body).toBe(refusalText("api.github.com", ["registry.test"]));
    expect(proxy.blockedSince(startedAt)).toEqual(["api.github.com"]);
    expect(proxy.blockedSince(Date.now() + 1000)).toEqual([]);
  });

  // Many sites share servers. Once a tunnel to a listed site is open, the
  // command says inside it which site it wants.
  it("closes a tunnel to a listed site that then asks for another site", async () => {
    const far = await recordingServer();
    const proxy = await proxyFor([`registry.test:${far.port}`]);
    const tunnel = await connect(proxy.port, `registry.test:${far.port}`);
    askFor(tunnel, "www.elsewhere.test");
    await closed(tunnel.socket);
    expect(far.received().length).toBe(0);
    // The site that is not on the list is the one reported, and not the
    // listed site the tunnel was opened for.
    expect(proxy.blockedSince(0)).toEqual(["www.elsewhere.test"]);
  });

  it("closes a tunnel that asks for a different listed site, and records nothing", async () => {
    const far = await recordingServer();
    const proxy = await proxyFor([`registry.test:${far.port}`, `other.test:${far.port}`]);
    const tunnel = await connect(proxy.port, `registry.test:${far.port}`);
    askFor(tunnel, "other.test");
    await closed(tunnel.socket);
    expect(far.received().length).toBe(0);
    expect(proxy.blockedSince(0)).toEqual([]);
  });

  // A client writes the dot and leaves it out of the first message.
  it("lets through a listed site written with a final dot", async () => {
    const far = await recordingServer();
    const proxy = await proxyFor([`registry.test:${far.port}`]);
    const tunnel = await connect(proxy.port, `registry.test.:${far.port}`);
    askFor(tunnel, "registry.test");
    await until(() => far.received().length > 0);
    expect(serverNameOf(far.received())).toBe("registry.test");
  });

  // Node's `fetch` sends an `http://` request this way.
  it("answers a tunnel whose first message is not TLS with the reason", async () => {
    const far = await recordingServer();
    const proxy = await proxyFor([`registry.test:${far.port}`]);
    const tunnel = await connect(proxy.port, `registry.test:${far.port}`);
    let answer = "";
    tunnel.socket.on("data", (chunk: Buffer) => {
      answer += chunk.toString();
    });
    tunnel.socket.write("GET / HTTP/1.1\r\nHost: registry.test\r\n\r\n");
    await closed(tunnel.socket);
    expect(answer).toContain("403");
    expect(answer).toContain(TUNNEL_NEEDS_TLS);
    expect(far.received().length).toBe(0);
    expect(proxy.blockedSince(0)).toEqual([]);
  });

  // The proxy's sockets stay half open, so it has to notice the end.
  it("closes a tunnel whose client leaves before a first message, and records nothing", async () => {
    const far = await recordingServer();
    const proxy = await proxyFor([`registry.test:${far.port}`]);
    const tunnel = await connect(proxy.port, `registry.test:${far.port}`);
    tunnel.socket.end();
    await closed(tunnel.socket);
    expect(proxy.blockedSince(0)).toEqual([]);
  });

  // Without this a listed name pointed at 127.0.0.1 would reach every
  // local service through the proxy.
  it("refuses a listed site whose address is this computer, and says why", async () => {
    const proxy = await proxyFor(["registry.test"], {
      resolve: async () => ["93.184.216.34", "127.0.0.1"],
      refusesAddress: isPrivateAddress,
    });
    const tunnel = await connect(proxy.port, "registry.test:443");
    expect(tunnel.status).toContain("403");
    expect(tunnel.body).toBe(unreachableText("registry.test", "privateAddress"));
    // It is on the list, so it is not reported as a site to add.
    expect(proxy.blockedSince(0)).toEqual([]);
  });

  it("refuses an address written in place of a name", async () => {
    const proxy = await startSandboxProxy(["127.0.0.1"]);
    closers.push(() => proxy.close());
    expect((await connect(proxy.port, "127.0.0.1:443")).status).toContain("403");
  });

  // Offline looks like this, for every site on the list.
  it("says a listed site's name did not resolve, and does not call it blocked", async () => {
    const proxy = await proxyFor(["registry.test"], {
      resolve: async () => {
        throw new Error("ENOTFOUND");
      },
      refusesAddress: isPrivateAddress,
    });
    const tunnel = await connect(proxy.port, "registry.test:443");
    expect(tunnel.status).toContain("502");
    expect(tunnel.body).toBe(unreachableText("registry.test", "noAddress"));
    expect(proxy.blockedSince(0)).toEqual([]);
  });
});

describe("the proxy, for http", () => {
  async function site(): Promise<{ port: number; hosts: () => string[] }> {
    const hosts: string[] = [];
    const server = http.createServer((request, response) => {
      hosts.push(request.headers.host ?? "");
      response.end("from the site");
    });
    return { port: await listening(server), hosts: () => hosts };
  }

  it("forwards a request to a listed site", async () => {
    const far = await site();
    const proxy = await proxyFor([`registry.test:${far.port}`]);
    const answer = await get(proxy.port, `http://registry.test:${far.port}/pkg`);
    expect(answer).toEqual({ status: 200, body: "from the site" });
  });

  it("refuses a site that is not on the list, by name", async () => {
    const proxy = await proxyFor(["registry.test"]);
    const answer = await get(proxy.port, "http://elsewhere.test/");
    expect(answer.status).toBe(403);
    expect(answer.body).toContain("The sandbox may not reach elsewhere.test.");
    expect(proxy.blockedSince(0)).toEqual(["elsewhere.test"]);
  });

  it("sends the address's own site as the Host, whatever the command wrote", async () => {
    const far = await site();
    const proxy = await proxyFor([`registry.test:${far.port}`]);
    await get(proxy.port, `http://registry.test:${far.port}/`, { Host: "www.elsewhere.test" });
    expect(far.hosts()).toEqual([`registry.test:${far.port}`]);
  });

  it("refuses a request with no whole address", async () => {
    const proxy = await proxyFor(["registry.test"]);
    expect((await get(proxy.port, "/etc/passwd")).status).toBe(403);
  });

  // Without this a command waits for bytes that never come.
  it("ends the command's download when the site cuts its answer short", async () => {
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { "Content-Length": "1000" });
      response.write("partial", () => response.socket?.destroy());
    });
    const port = await listening(server);
    const proxy = await proxyFor([`registry.test:${port}`]);
    const whole = await new Promise<boolean>((resolve, reject) => {
      const request = http.request(
        {
          host: "127.0.0.1",
          port: proxy.port,
          path: `http://registry.test:${port}/pkg`,
          agent: false,
        },
        (response) => {
          response.resume();
          response.on("close", () => resolve(response.complete));
        },
      );
      request.on("error", reject);
      request.end();
    });
    expect(whole).toBe(false);
  });
});

describe("sandboxProxyFor", () => {
  it("gives one proxy to the same list, in any order, and another to a different list", async () => {
    const first = await sandboxProxyFor(["a.test", "b.test"]);
    const again = await sandboxProxyFor(["B.test", "a.test"]);
    const other = await sandboxProxyFor(["a.test"]);
    closers.push(
      () => first.close(),
      () => other.close(),
    );
    expect(again.port).toBe(first.port);
    expect(other.port).not.toBe(first.port);
  });

  it("tries again after a start that failed", async () => {
    const failing = async (): Promise<SandboxProxy> => {
      throw new Error("no file descriptors");
    };
    await expect(sandboxProxyFor(["retry.test"], failing)).rejects.toThrow("no file descriptors");
    const proxy = await sandboxProxyFor(["retry.test"]);
    closers.push(() => proxy.close());
    expect(proxy.port).toBeGreaterThan(0);
  });
});
