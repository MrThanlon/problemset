import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const [, , codeFile, entryName = "solve"] = process.argv;
if (!codeFile) {
  console.error("runner: usage: runner.js <code-file> [entry]");
  process.exit(1);
}
if (!/^[A-Za-z_$][\w$]*$/.test(entryName)) {
  console.error(`runner: invalid entry name "${entryName}"`);
  process.exit(1);
}

const raw = fs.readFileSync(codeFile, "utf8");
const code = stripTypeScriptTypes(raw);
const args = JSON.parse(fs.readFileSync(0, "utf8"));
const fn = new Function(`${code}\n;return ${entryName};`)();
if (typeof fn !== "function") {
  console.error(`runner: entry "${entryName}" is not a function`);
  process.exit(1);
}

const t0 = process.hrtime.bigint();
const result = fn(...args);
const elapsed = Number(process.hrtime.bigint() - t0) / 1e9;
const output = result === undefined ? null : result;
fs.writeSync(1, JSON.stringify({ result: output, time: elapsed }) + "\n");
