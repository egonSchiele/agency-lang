import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { parseAgency } from "../parser.js";
import { TypescriptPreprocessor } from "../preprocessors/typescriptPreprocessor.js";
import { readAlwaysScope, type AlwaysTagProblem } from "./alwaysTag.js";
import type { ScopedField } from "../runtime/alwaysScope.js";
import type { EffectDeclaration } from "../types/effectDeclaration.js";
import { SHARED_APPROVAL_SETS } from "../runtime/alwaysChoices.js";
import { builtinEffectSets } from "../runtime/effectSets.js";

const STDLIB = path.resolve(__dirname, "../../stdlib");

function agencyFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return agencyFiles(full);
    }
    return entry.name.endsWith(".agency") ? [full] : [];
  });
}

type Declared = { file: string; effect: string; scope: string[]; problems: AlwaysTagProblem[] };

function effectDeclarations(file: string): EffectDeclaration[] {
  const parsed = parseAgency(fs.readFileSync(file, "utf8"));
  if (!parsed.success) {
    throw new Error(`${file}: ${parsed.message}`);
  }
  // attachTags() only, not preprocess(): the full pipeline wants a
  // compilation unit and runs every transform, which stdlib files with
  // splices or templates may not survive standalone.
  new TypescriptPreprocessor(parsed.result).attachTags();
  return parsed.result.nodes.filter(
    (node): node is EffectDeclaration => node.type === "effectDeclaration",
  );
}

function describeField(field: ScopedField): string {
  if (field.matchPrefix === true) {
    return `${field.field}…`;
  }
  return field.matchSubpaths ? `${field.field}/**` : field.field;
}

function declared(file: string, decl: EffectDeclaration): Declared {
  const { fields, problems } = readAlwaysScope(decl.tags);
  return { file, effect: decl.effect, scope: fields.map(describeField), problems };
}

/** Every effect declaration in the stdlib, one entry per DECLARATION.
 *  Some effects are declared in two files (`std::read` and `std::write`
 *  in both `stdlib/index.agency` and `stdlib/agency.agency`); keeping
 *  every declaration lets the test check that all copies agree instead
 *  of letting the last file parsed win. */
function stdlibDeclarations(): Declared[] {
  return agencyFiles(STDLIB).flatMap((file) =>
    effectDeclarations(file).map((decl) => declared(file, decl)),
  );
}

// The decision table from the spec (§5.6). Adding an effect to the stdlib
// means adding a row here, so nobody ships an effect without deciding
// what "always approve when" means for it.
const EXPECTED: Record<string, string[]> = {
  "std::read": ["dir/**"],
  "std::readBinary": ["dir/**"],
  "std::readImage": ["dir/**"],
  "std::cropImage": ["dir/**", "outDir/**"],
  "std::pasteImages": [],
  // An upload pins the folder and the model: "always" means "send images
  // from here to this model", not "to anyone".
  "std::uploadImage": ["model", "dir/**"],
  "std::vision": ["dir/**"],
  "std::write": ["dir/**"],
  "std::writeBinary": ["dir/**"],
  "std::edit": ["dir/**"],
  "std::ls": ["dir/**"],
  "std::glob": ["dir/**"],
  "std::grep": ["dir/**"],
  "std::mkdir": ["dir/**"],
  "std::remove": ["target/**"],
  "std::copy": ["src/**", "dest/**"],
  "std::move": ["src/**", "dest/**"],
  "std::applyPatch": [],
  "std::llm::registerProvider": ["path"],
  // The program, as much of the arguments as the person picks, and the
  // folder the command runs in.
  "std::exec": ["command", "args…", "cwd/**"],
  "std::bash": ["command", "cwd"],
  "std::bash::readonly": ["command", "cwd"],
  "std::run": [],
  // Pins the file being started. The policy, the limits, and the
  // arguments are not pinned.
  "std::spawn": ["dir", "filename"],
  // Pins the agent being connected to. The name and the callback address
  // this program gives are not pinned.
  "std::connect": ["address"],
  // A connect that asks for a scope or gives a group. Pins the agent, the
  // scopes and the groups, each list whole: an answer for one connect
  // must not cover a later one that asks for more, or that labels the
  // agent into a group a `from.group` rule approves.
  "std::connectWithScopes": ["address", "scopes", "groups"],
  // A connect that lends functions. Pins the agent, the groups, and the
  // names of the functions, each list whole: an answer for one connect
  // must not cover a later one that lends another function.
  "std::connectWithCallerTools": ["address", "groups", "callerTools"],
  // Pins nothing: approving it answers in the caller's place, which
  // fails the call. The rule for it is "propagate".
  "std::callerTool": [],
  // Pins the agent and the tool. The arguments are not pinned, so one
  // answer covers every call of that tool on that agent.
  "std::agentCall": ["address", "tool"],
  // Never raised: the serving policy is checked against it as data when
  // another agent asks to connect, so no approval prompt ever offers it.
  "std::incomingConnection": [],
  // Pins nothing: the owner's prompt offers "once" only, and a lasting
  // grant of a scope is a rule the owner writes in the serving policy.
  "std::connectionScope": [],
  "std::git::status": ["cwd/**"],
  "std::git::log": ["cwd/**"],
  "std::git::diff": ["cwd/**"],
  "std::git::show": ["cwd/**"],
  "std::git::branchList": ["cwd/**"],
  "std::git::remoteList": ["cwd/**"],
  "std::git::blame": ["cwd/**"],
  "std::git::stashList": ["cwd/**"],
  "std::git::add": ["cwd/**"],
  "std::git::commit": ["cwd/**"],
  "std::git::checkout": ["cwd/**"],
  "std::git::switch": ["cwd/**"],
  "std::git::branchCreate": ["cwd/**"],
  "std::git::branchDelete": ["cwd/**"],
  "std::git::stashPush": ["cwd/**"],
  "std::git::stashPop": ["cwd/**"],
  "std::git::restore": ["cwd/**"],
  "std::git::worktreeAdd": ["cwd/**"],
  "std::git::push": ["cwd/**"],
  "std::git::fetch": ["cwd/**"],
  "std::git::clone": ["host", "cwd/**"],
  "std::env": ["name"],
  "std::setEnv": ["name"],
  "std::getSecret": ["service", "key"],
  "std::setSecret": ["service", "key"],
  "std::deleteSecret": ["service", "key"],
  "std::authorize": ["name"],
  "std::getAccessToken": ["name"],
  "std::revokeAuth": ["name"],
  "std::authorizeCalendar": ["clientId"],
  "std::http::fetch": ["method", "baseUrl"],
  "std::http::fetchJSON": ["method", "baseUrl"],
  "std::http::fetchMarkdown": ["method", "baseUrl"],
  "std::openUrl": ["host"],
  "std::search": [],
  "std::tavilySearch": [],
  "std::wikipedia::search": [],
  "std::wikipedia::summary": [],
  "std::wikipedia::article": [],
  "std::weather": [],
  "std::browserUse": [],
  "std::sendEmail": ["to"],
  "std::sendSms": ["to"],
  "std::sendIMessage": ["to"],
  "std::notify": [],
  "std::say": [],
  "std::synthesizeSpeech": [],
  "std::localSpeech": [],
  "std::transcribe": [],
  "std::ocr": ["dir/**"],
  "std::ocrCloud": [],
  "std::viewFile": ["dir/**"],
  "std::record": [],
  "std::screenshot": [],
  "std::clipboardCopy": [],
  "std::clipboardPaste": [],
  "mcp::call": ["server", "tool"],
  // Connecting pins the command and the address, so an "always" answer never
  // covers a different server under the same name.
  "mcp::connect": ["server", "command", "env", "url"],
  "std::downloadModel": ["model", "dir/**"],
  "mcp::logout": ["server"],
  // GitHub: an "always" answer pins to one repository, never the account.
  "std::github::prList": ["owner", "repo"],
  "std::github::prGet": ["owner", "repo"],
  "std::github::prDiff": ["owner", "repo"],
  "std::github::prFiles": ["owner", "repo"],
  "std::github::prReviewList": ["owner", "repo"],
  "std::github::prReviewCommentList": ["owner", "repo"],
  "std::github::prChecks": ["owner", "repo"],
  "std::github::issueList": ["owner", "repo"],
  "std::github::issueGet": ["owner", "repo"],
  "std::github::issueCommentList": ["owner", "repo"],
  "std::github::issueSearch": ["owner", "repo"],
  "std::github::runGet": ["owner", "repo"],
  "std::github::runLog": ["owner", "repo"],
  "std::github::runJobs": ["owner", "repo"],
  "std::github::runList": ["owner", "repo"],
  "std::github::checkRunAnnotations": ["owner", "repo"],
  "std::github::prReviewComment": ["owner", "repo"],
  "std::github::prReview": ["owner", "repo"],
  "std::github::prApprove": ["owner", "repo"],
  "std::github::issueCreate": ["owner", "repo"],
  "std::github::issueComment": ["owner", "repo"],
  "std::github::prCreate": ["owner", "repo"],
  "std::github::issueUpdate": ["owner", "repo"],
  "std::github::issueLabel": ["owner", "repo"],
  // Pins the store's folder, whole: "always" means every key of this one
  // store, and no other folder.
  "std::storeRead": ["store"],
  "std::storeWrite": ["store"],
  "std::skills::skillsDir": ["dir/**"],
  "std::skills::commandsDir": ["dir/**"],
  "std::skills::save": ["dir/**"],
  // A review is a human look at one draft; an "always" answer would
  // make the look meaningless, so nothing is pinned.
  "std::skills::review": [],
  "std::toolbox::scan": ["dir/**"],
  "std::toolbox::recordUse": ["dir/**"],
  // The toolbox's own file work pins the toolbox root, not the staging
  // directory: a staging name ends in a random number and never recurs.
  "std::toolbox::writeFile": ["root/**"],
  "std::toolbox::createStaging": ["root/**"],
  "std::toolbox::removeStaging": ["root/**"],
  "std::toolbox::removeStagedFile": ["root/**"],
  "std::toolbox::review": [],
  "std::toolbox::save": ["dir/**"],
  // Running a workflow pins its name and its directory. The inputs change
  // with every run, so they are never pinned.
  "std::workflow::run": ["name", "dir/**"],
  // A directory of saved workflows: reading it pins the directory. Saving
  // pins the workflow's name too, since a save replaces a workflow of
  // that name, so "always" means this workflow in this directory.
  "std::workflow::scan": ["dir/**"],
  "std::workflow::save": ["name", "dir/**"],
  // A review of a designed workflow, like the skills and toolbox reviews:
  // nothing is pinned.
  "std::workflow::review": [],
  "std::listEvents": ["calendarId"],
  // createEvent and updateEvent carry no calendarId in their payload.
  "std::createEvent": [],
  "std::updateEvent": [],
  "std::deleteEvent": ["calendarId"],
  "std::notes::create": ["folder"],
  "std::notes::append": ["folder"],
  "std::notes::read": ["folder"],
  "std::notes::search": ["folder"],
  "std::notes::list": ["folder"],
  "std::notes::delete": ["folder"],
  "std::question": [],
  "std::agents::planApprove": [],
  // Pins the session asked, by its name and folder. The message is not
  // pinned, and neither is the port, which changes when it restarts.
  "std::agents::askAgent": ["name", "folder"],
  "std::exit": [],
  // Query-style data connectors and S3: no field worth pinning.
  "std::aws::s3::get": [],
  "std::aws::s3::getBinary": [],
  "std::aws::s3::put": [],
  "std::aws::s3::putBinary": [],
  "std::aws::s3::createBucket": [],
  "std::aws::s3::presignGet": [],
  "std::bluesky": [],
  "std::dbnomics": [],
  "std::edgar": [],
  "std::fred": [],
  "std::gdelt": [],
  "std::hackernews": [],
  "std::littlesis": [],
  "std::usaspending": [],
  "std::wikidata": [],
  "std::yc": [],
};

describe("every stdlib effect has a decided always-scope", () => {
  const declarations = stdlibDeclarations();

  it("has no malformed tags", () => {
    const malformed = declarations.filter((one) => one.problems.length > 0);
    expect(malformed.map((one) => `${one.file} ${one.effect}`)).toEqual([]);
  });

  it("matches the decision table", () => {
    // Effects declared in the stdlib but missing from the table, and rows
    // in the table with no declaration, both fail here.
    const declaredEffects = declarations
      .map((one) => one.effect)
      .filter((effect, index, list) => list.indexOf(effect) === index)
      .sort();
    expect(declaredEffects).toEqual(Object.keys(EXPECTED).sort());
    const wrong = declarations.filter(
      (one) => JSON.stringify(one.scope) !== JSON.stringify(EXPECTED[one.effect]),
    );
    expect(wrong.map((one) => `${one.file} ${one.effect}: ${one.scope.join(",")}`)).toEqual([]);
  });

  // One answer at the prompt saves the same rule under every member of
  // these sets, so the rule must mean the same thing for each of them.
  it("gives every member of a shared approval set the same scope", () => {
    const sets = builtinEffectSets();
    const scopeOf = (effect: string) =>
      declarations
        .find((one) => one.effect === effect)
        ?.scope.toSorted()
        .join(",");
    const mismatches = Object.keys(SHARED_APPROVAL_SETS).flatMap((name) => {
      const members = sets[name]?.members ?? [];
      expect(members, `${name} is not a built-in effect set`).not.toEqual([]);
      const first = scopeOf(members[0]);
      return members
        .filter((member) => scopeOf(member) === undefined || scopeOf(member) !== first)
        .map((member) => `${name}: ${member} is "${scopeOf(member)}", ${members[0]} is "${first}"`);
    });
    expect(mismatches).toEqual([]);
  });
});
