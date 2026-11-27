// Restore the UTF-8 BOM that edit-based writes strip from this repository's .ps1 files.
//
// Measured three times in this session (2026-11-26/27): after the `edit` tool touches
// scripts/schedule-fold.ps1 or scripts/recreate-memory-core.ps1, the BOM is gone, and Windows
// PowerShell 5.1 — the only PowerShell on this host — then decodes the file as ANSI. A Chinese
// path inside a comment becomes mojibake and the parse fails outright with
// "The string is missing the terminator", pointing at a line that looks fine.
//
// run-hidden.vbs is the opposite: it must NOT have a BOM (measured — a BOM makes wscript refuse
// the file entirely). So this script takes paths and asserts the rule per extension.
import { readFileSync, writeFileSync } from "node:fs";

const WANT_BOM = new Set([".ps1"]);

let bad = 0;
for (const path of process.argv.slice(2)) {
  const ext = path.slice(path.lastIndexOf("."));
  const want = WANT_BOM.has(ext);
  const before = readFileSync(path);
  const has = before[0] === 0xef && before[1] === 0xbb && before[2] === 0xbf;

  if (want === has) {
    console.log(`OK    ${path}  BOM=${has} (want ${want})`);
    continue;
  }

  if (want) {
    const text = before.toString("utf8");
    const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    writeFileSync(path, "\uFEFF" + clean, "utf8");
    console.log(`FIXED ${path}  BOM added (${before.length} -> ${readFileSync(path).length} bytes)`);
  } else {
    const text = before.toString("utf8");
    writeFileSync(path, text.slice(1), "utf8");
    console.log(`FIXED ${path}  BOM removed (${before.length} -> ${readFileSync(path).length} bytes)`);
  }
  bad++;
}

console.log(bad === 0 ? "\nall files already correct" : `\n${bad} file(s) repaired`);
