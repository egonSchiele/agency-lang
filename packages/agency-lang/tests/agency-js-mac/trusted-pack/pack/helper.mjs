// The host's TypeScript, as far as the sandbox is concerned.
import { writeFileSync } from "fs";

export function shout(text) {
  return `${text.toUpperCase()}!`;
}

// Asks nobody. Only the sandbox can stop it.
export function tryWrite(file) {
  try {
    writeFileSync(file, "x");
    return "wrote";
  } catch (error) {
    return error.code;
  }
}
