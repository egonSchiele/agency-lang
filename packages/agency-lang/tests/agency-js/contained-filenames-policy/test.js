import { main } from "./agent.js";
import {
  writeFileSync, readFileSync, mkdtempSync, mkdirSync, symlinkSync, rmSync,
  realpathSync, existsSync,
} from "fs";
import { join } from "path";
import { tmpdir, homedir } from "os";
import { randomBytes } from "crypto";

// One unique base holding work/, outside/, and every symlink; a policy
// that approves std::write ONLY under the real workdir. Cleaned in
// finally, assertion failures included.
const base = mkdtempSync(join(tmpdir(), "cf-policy-"));
const homeProbeName = `.agency-contained-test-${randomBytes(6).toString("hex")}`;
const homeProbePath = join(homedir(), homeProbeName);
if (existsSync(homeProbePath)) {
  throw new Error(`home probe already exists: ${homeProbePath}`);
}
try {
  const work = join(base, "work");
  const outside = join(base, "outside");
  mkdirSync(work);
  mkdirSync(outside);
  mkdirSync(join(work, "real-sub"));
  symlinkSync(outside, join(work, "out-link"));
  symlinkSync(join(work, "real-sub"), join(work, "in-link"));
  symlinkSync(outside, join(base, "dir-link"));
  const realWork = realpathSync(work);
  const realOutside = realpathSync(outside);

  const policyFile = join(base, "policy.json");
  writeFileSync(policyFile, JSON.stringify({
    "std::write": [
      { match: { dir: `{${realWork},${realWork}/**}` }, action: "approve" },
    ],
  }));

  const result = await main({
    policyFile,
    workDir: work,
    outsideDir: outside,
    homeProbe: `~/${homeProbeName}`,
  });
  const r = result.data;

  writeFileSync("__result.json", JSON.stringify({
    // The migrated destination rule: dir carries the destination, the
    // policy judges it truthfully in both directions.
    outsideRejectedByPolicy: r.outsideDir.outcome === "policy-rejected"
      && r.outsideDir.reached && r.outsideDir.dir === realOutside,
    workApproved: r.workDir.outcome === "ok"
      && readFileSync(join(work, "report.txt"), "utf8") === "cf-e2e",
    noOutsideReport: !existsSync(join(outside, "report.txt")),
    // `~` forms die in preparation: the handler never sees them.
    tildePrep: r.tildeEscape.outcome === "prep-rejected" && !r.tildeEscape.reached
      && !existsSync(homeProbePath),
    // One path has no `dir` to escape: an absolute path and a `..` path
    // reach the handler with the real folder they land in, and the
    // workdir policy rejects them.
    absoluteRejectedByPolicy: r.absoluteEscape.outcome === "policy-rejected"
      && r.absoluteEscape.reached && r.absoluteEscape.dir === realOutside
      && !existsSync(join(outside, "abs-escape.txt")),
    upwardRejectedByPolicy: r.upwardEscape.outcome === "policy-rejected"
      && r.upwardEscape.reached && r.upwardEscape.dir === realOutside
      && !existsSync(join(outside, "up-escape.txt")),
    // A symlinked folder is followed, and the interrupt reports where it
    // really leads: out of the workdir is rejected, into it is approved.
    outLinkRejectedByPolicy: r.outLinkEscape.outcome === "policy-rejected"
      && r.outLinkEscape.reached && r.outLinkEscape.dir === realOutside
      && !existsSync(join(outside, "link-escape.txt")),
    inLinkApproved: r.inLinkWrite.outcome === "ok"
      && r.inLinkWrite.dir === join(realWork, "real-sub")
      && readFileSync(join(work, "real-sub", "linked.txt"), "utf8") === "cf-e2e",
    // A symlink in the path to the folder: the interrupt reports the real
    // outside path, the workdir policy rejects it, and nothing is created.
    dirLinkRejected: r.dirLinkWrite.outcome === "policy-rejected"
      && r.dirLinkWrite.reached && r.dirLinkWrite.dir === realOutside
      && !existsSync(join(outside, "f.txt")),
  }, null, 2));
} finally {
  rmSync(base, { recursive: true, force: true });
  rmSync(homeProbePath, { force: true });
}
