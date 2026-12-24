import { agency } from "agency-lang/runtime";

// Raises directly on the caller's run, with no withResumableScope. The
// interrupt id is then stored on the frame of the Agency code that called.
export async function ask(name) {
  const response = await agency.interrupt({
    effect: "test::ask",
    message: `ask ${name}`,
    data: { name },
  });
  return response.type === "approve" ? response.value : "rejected";
}
