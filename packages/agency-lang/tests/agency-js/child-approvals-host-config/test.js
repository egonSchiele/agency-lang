// sandbox.unansweredChildInterrupts set for one run, with `hostConfig`. A
// resume does not remember `hostConfig`, so a host passes the setting on
// every resume, as it passes its policy. The last case shows what a host
// that forgets gets: no error, and the child's approvals count again.
//
// The child writes into a temporary folder made here, and nowhere else.
import { runChild, hasInterrupts, approve, respondToInterrupts } from "./agent.js";
import { existsSync, mkdtempSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const dir = mkdtempSync(join(tmpdir(), "child-approvals-host-config-"));
const policy = { "std::run": [{ action: "approve" }] };
const sendOn = { sandbox: { unansweredChildInterrupts: "propagate" } };

const effectsOf = (data) => (hasInterrupts(data) ? data.map((interrupt) => interrupt.effect) : []);

/** Run the two-write child. `start` and `resume` are the `hostConfig` of
 *  each leg, or undefined for none. Says what surfaced on each leg and
 *  which files exist at the end. */
async function twoWrites({ name, start, resume }) {
  const first = join(dir, `${name}-first.txt`);
  const second = join(dir, `${name}-second.txt`);
  const started = await runChild(
    "twoWrites.agency",
    { first, second },
    { policy, hostConfig: start },
  );
  const surfacedAtStart = effectsOf(started.data);
  const written = () => ({ first: existsSync(first), second: existsSync(second) });
  if (surfacedAtStart.length === 0) {
    return { surfacedAtStart, written: written() };
  }
  const resumed = await respondToInterrupts(started.data, [approve()], {
    invocation: { policy, hostConfig: resume },
  });
  return { surfacedAtStart, surfacedAfterResume: effectsOf(resumed.data), written: written() };
}

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      // No hostConfig: today's behaviour. Both writes run, nothing asked.
      withoutTheSetting: await twoWrites({ name: "without" }),
      // On the start and on the resume: each write surfaces in turn.
      onEveryLeg: await twoWrites({ name: "every-leg", start: sendOn, resume: sendOn }),
      // Forgotten on the resume: the second write goes through unasked.
      forgottenOnResume: await twoWrites({ name: "forgotten", start: sendOn }),
    },
    null,
    2,
  ),
);
