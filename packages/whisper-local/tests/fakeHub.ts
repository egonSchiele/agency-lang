import * as crypto from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { DownloadOptions } from "agency-lang/stdlib-lib/hubDownload.js";
import type { LockfileEntry } from "../src/types.js";

const PIECE_BYTES = 16 * 1024;

/** A model host on this machine. It serves byte ranges, as Hugging Face does. */
export class FakeHub {
  /** How many bytes of files it has sent. */
  sentBytes = 0;
  /** After sending this many, it drops every connection. */
  dropAfter = Number.POSITIVE_INFINITY;
  /** The wait before each piece, so a test can act in the middle. */
  pieceDelayMs = 0;

  private readonly server: Server;
  private readonly bodies: Record<string, Buffer> = {};

  constructor() {
    this.server = createServer((request, response) => {
      const body = this.bodies[(request.url ?? "").split("/").pop() ?? ""];
      const range = /bytes=(\d+)-(\d+)/.exec(request.headers.range ?? "");
      if (this.sentBytes >= this.dropAfter) {
        request.socket.destroy();
      } else if (range === null) {
        response.writeHead(200).end();
      } else {
        const [start, last] = [Number(range[1]), Number(range[2])];
        response.writeHead(206, { "content-range": `bytes ${start}-${last}/${body.length}` });
        void this.send(response, body.subarray(start, last + 1));
      }
    });
  }

  start(): Promise<void> {
    return new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
  }

  stop(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** Serves `body` under `name`, and returns its lockfile entry. */
  add(name: string, body: Buffer): LockfileEntry {
    this.bodies[name] = body;
    return {
      url: `https://huggingface.co/someone/models/resolve/${"a".repeat(40)}/${name}`,
      sha256: crypto.createHash("sha256").update(body).digest("hex"),
      sizeBytes: body.length,
    };
  }

  /** Points the downloader here, with small chunks and short waits. */
  options(): DownloadOptions {
    const { port } = this.server.address() as AddressInfo;
    return {
      hubUrl: `http://127.0.0.1:${port}`,
      allowHttp: true,
      chunkBytes: 64 * 1024,
      concurrency: 2,
      retryDelayMs: 1,
    };
  }

  private async send(response: ServerResponse, bytes: Buffer): Promise<void> {
    for (let at = 0; at < bytes.length; at += PIECE_BYTES) {
      if (this.pieceDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.pieceDelayMs));
      }
      if (this.sentBytes >= this.dropAfter) {
        response.destroy();
        return;
      }
      const piece = bytes.subarray(at, at + PIECE_BYTES);
      this.sentBytes += piece.length;
      response.write(piece);
    }
    response.end();
  }
}
