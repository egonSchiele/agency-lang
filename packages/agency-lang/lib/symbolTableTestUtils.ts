import { deepFreeze } from "./runtime/utils.js";
import type { SymbolTable } from "./symbolTable.js";

/**
 * Freeze everything a run's table shares with the files that read it: each
 * file's symbols, and every effect declaration. ES modules run in strict
 * mode, so a write into any of them then throws a TypeError.
 */
export function deepFreezeTable(table: SymbolTable): void {
  for (const file of table.filePaths()) {
    deepFreeze(table.getFile(file));
  }
  for (const { decl } of table.allEffectDeclarations()) {
    deepFreeze(decl);
  }
}
