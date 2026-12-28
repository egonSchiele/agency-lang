// One file that does not compile must not stop the rest: `agency test js`
// runs the other folders, and the coverage report skips the file.
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { safeDeleteDirectoryWithin } from "../../../dist/lib/utils.js";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "../../../dist/scripts/agency.js");
const work = join(here, "work");

function agency(args, cwd) {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  return { exitCode: r.status ?? 1, output: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function write(relPath, text) {
  const target = join(work, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

const GOOD = "node main(): number {\n  return 1\n}\n";
const BROKEN = 'node main() {\n  return eval("1")\n}\n';

// A js test that leaves a file behind, so the check does not depend on the
// runner's own report. The broken folders sort before the good one.
const RECORDS_THAT_IT_RAN = [
  'import { writeFileSync } from "fs";',
  'writeFileSync("ran.txt", "yes");',
  'writeFileSync("__result.json", "1");',
  "",
].join("\n");
const jsFolder = (name, source) => {
  write(`js/${name}/main.agency`, source);
  write(`js/${name}/test.js`, RECORDS_THAT_IT_RAN);
  write(`js/${name}/fixture.json`, "1\n");
};
const ran = (name) => existsSync(join(work, "js", name, "ran.txt"));

const CASE = JSON.stringify({
  tests: [
    {
      nodeName: "main",
      input: "",
      expectedOutput: "1",
      evaluationCriteria: [{ type: "exact" }],
    },
  ],
});

safeDeleteDirectoryWithin(here, work);
let result;
try {
  jsFolder("a-broken", BROKEN);
  // An earlier compile left its output behind. It must not run.
  write("js/a-broken/main.js", "export const old = true;\n");
  jsFolder("b-badconfig", GOOD);
  write("js/b-badconfig/agency.json", "{ not json");
  jsFolder("c-good", GOOD);
  const js = agency(["test", "js", "js"], work);

  write("cov/broken.agency", BROKEN);
  write("cov/broken.test.json", CASE);
  write("cov/good.agency", GOOD);
  write("cov/good.test.json", CASE);
  const coverage = agency(["test", "run", "--coverage", "cov"], work);

  // `agency pack` compiles ok.agency before it reaches the broken import.
  write("pack/ok.agency", "export def one(): number {\n  return 1\n}\n");
  write("pack/broken.agency", 'export def two(): number {\n  return eval("2")\n}\n');
  write(
    "pack/main.agency",
    'import { one } from "./ok.agency"\nimport { two } from "./broken.agency"\n\n' +
      "node main() {\n  return one() + two()\n}\n",
  );
  const pack = agency(["pack", "pack/main.agency", "-o", "out.mjs"], work);

  result = {
    js: {
      exitCode: js.exitCode,
      ran: ["a-broken", "b-badconfig", "c-good"].filter(ran),
      oldOutputKept: readFileSync(join(work, "js/a-broken/main.js"), "utf8").includes("old"),
      namesTheError: js.output.includes("AG4014"),
      namesTheConfig: js.output.includes("Error loading config"),
    },
    coverage: {
      exitCode: coverage.exitCode,
      skipsBroken: /could not compile .*broken\.agency, skipping/.test(coverage.output),
      reportsGood: /good\.agency.*%/.test(coverage.output),
    },
    pack: {
      exitCode: pack.exitCode,
      namesTheError: pack.output.includes("AG4014"),
      printsStack: /^\s+at /m.test(pack.output),
      generatedFilesLeft: ["pack/ok.js", "pack/main.__pack__.js", "out.mjs"].filter((name) =>
        existsSync(join(work, name)),
      ),
    },
  };
} finally {
  safeDeleteDirectoryWithin(here, work);
}

writeFileSync("__result.json", JSON.stringify(result, null, 2));
