import { agency } from "agency-lang/runtime";
import * as smoltalk from "smoltalk";

const wait = () => new Promise((resolve) => setTimeout(resolve, 5));

export function messageCount() {
  return agency.thread.current().getMessages().length;
}

// After an await, `agency.*` has no current run to read.
export async function directAfterWait() {
  await wait();
  try {
    agency.thread.user("pushed directly");
    return "worked";
  } catch (error) {
    // Only the missing-run error counts. Any other error is a different bug.
    return String(error.message).includes("No run is current here")
      ? "threw"
      : `another error: ${error.message}`;
  }
}

// 1. Take what you need before the await.
export async function takenBeforeWait(text) {
  const thread = agency.thread.current();
  await wait();
  thread.push(smoltalk.userMessage(text));
}

// 2. Use what the handle holds.
export async function throughTheHandle(text) {
  const run = agency.current();
  await wait();
  run.threads.getOrCreateActive().push(smoltalk.userMessage(text));
}

// 3. Split the helper in two. Each function starts with the run current.
export async function loadText(text) {
  await wait();
  return text;
}

export function addText(text) {
  agency.thread.user(text);
}
