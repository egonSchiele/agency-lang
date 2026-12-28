import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const LIMIT_MS = 20000;
const POLL_MS = 50;

const child = spawn(process.execPath, ["./session.mjs"], {
  env: { ...process.env, NO_COLOR: "1" },
});
let printed = "";
child.stdout.on("data", (chunk) => (printed += chunk.toString()));
child.stderr.on("data", (chunk) => (printed += chunk.toString()));
const exited = new Promise((resolve) => child.on("exit", resolve));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until the session has printed `text`. Says whether it did. */
async function prints(text) {
  const deadline = Date.now() + LIMIT_MS;
  while (Date.now() < deadline && !printed.includes(text)) {
    await wait(POLL_MS);
  }
  return printed.includes(text);
}

const type = (line) => child.stdin.write(`${line}\n`);

await prints("> ");
type("hello");
const firstTurn = await prints("finished: hello");
type("pause here");
const hostGotPause = await prints("HOST GOT A PAUSE");
// The resumed round reads a line before it goes back into the turn, and
// drops it. It then finishes the turn that paused.
type("dropped");
const turnFinished = await prints("finished: pause here");
child.stdin.end();
const ended = await prints("HOST GOT: chat over");
child.kill();
await exited;

writeFileSync(
  "__result.json",
  JSON.stringify(
    { firstTurn, hostGotPause, printedAnError: printed.includes("Error:"), turnFinished, ended },
    null,
    2,
  ),
);
