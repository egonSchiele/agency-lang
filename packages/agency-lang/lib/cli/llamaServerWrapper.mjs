// Runs `llama-server` for `agency local serve`:
//
//   node llamaServerWrapper.mjs <llama-server> <args...>
//
// The pool stops a model by signalling the process it spawned, which is
// this one. Node's default on SIGTERM is to exit at once, which would
// leave llama-server running and holding its memory while the pool counts
// it as free. So a SIGTERM or SIGINT is passed on, and this process exits
// only after llama-server has, with its code.
//
// With AGENCY_EXIT_WITH_PARENT=1, as the pool sets, standard input is a
// pipe Agency never writes to, and it closes when Agency exits for any
// reason; llama-server is stopped then too. This is what
// `exit_when_parent_goes` does for the Python servers. SIGKILL cannot be
// caught: a SIGKILL to this process leaves llama-server running.
import { spawn } from "node:child_process";

const [program, ...args] = process.argv.slice(2);
const child = spawn(program, args, { stdio: ["ignore", "inherit", "inherit"] });

function stop(signal) {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill(signal);
  }
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => stop(signal));
}

if (process.env.AGENCY_EXIT_WITH_PARENT === "1") {
  process.stdin.on("end", () => stop("SIGTERM"));
  process.stdin.on("close", () => stop("SIGTERM"));
  process.stdin.resume();
}

child.on("error", (err) => {
  console.error(`could not start ${program}: ${err.message}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  process.exit(code ?? (signal === null ? 0 : 1));
});
