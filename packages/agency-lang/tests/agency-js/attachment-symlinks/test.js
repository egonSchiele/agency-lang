import { attach, hasInterrupts, approve, respondToInterrupts } from "./agent.js";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";

const base = realpathSync(mkdtempSync(join(tmpdir(), "attachment-links-")));
const shared = join(base, "shared");
const secret = join(base, "secret.png");
const plain = join(shared, "plain.png");
mkdirSync(shared);
writeFileSync(secret, "secret");
writeFileSync(plain, "plain");
symlinkSync(secret, join(shared, "chart.png"));
symlinkSync(shared, join(base, "folder-link"));

/** Attach `path`, approving it, with `whileAsked` run before the answer. */
async function attachApproved(path, whileAsked = () => {}) {
  const asked = await attach(path);
  if (!hasInterrupts(asked.data)) {
    return { asked: null, ...asked.data };
  }
  const { effect, data } = asked.data[0];
  whileAsked();
  const { data: answer } = await respondToInterrupts(asked.data, [approve()]);
  return {
    asked: `${effect} ${join(data.dir, data.filename)}`,
    attached: answer.attached,
    refused: answer.error !== "",
  };
}

const result = {
  plainFile: await attachApproved(plain),
  // A link on the way to the file is fine: the question shows the real folder.
  throughALinkedFolder: await attachApproved(join(base, "folder-link", "plain.png")),
  link: await attachApproved(join(shared, "chart.png")),
  missing: await attachApproved(join(shared, "missing.png")),
  swappedForALinkWhileAsked: await attachApproved(plain, () => {
    unlinkSync(plain);
    symlinkSync(secret, plain);
  }),
};
rmSync(base, { recursive: true, force: true });
writeFileSync("__result.json", JSON.stringify(result, null, 2).split(base).join("<base>"));
