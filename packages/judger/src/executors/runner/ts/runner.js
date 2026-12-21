import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";

// Capture trusted references before user code is loaded (user code runs during
// `new Function(...)()` and could otherwise monkey-patch these globals).
const hrtime = process.hrtime.bigint.bind(process.hrtime);
const uptime = process.uptime.bind(process);
const stringify = JSON.stringify;
const writeSync = fs.writeSync;
const writeFileSync = fs.writeFileSync;
const toNumber = Number;

// Reference point for the runner process start (includes Node boot).
const processStart = hrtime() - BigInt(Math.max(0, Math.round(uptime() * 1e9)));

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

const preludeUs = toNumber((hrtime() - processStart) / 1000n);
writeSync(1, `START ${preludeUs}\n`);
const result = fn(...args);
const output = result === undefined ? null : result;
writeFileSync("/box/__judger_result__", stringify(output));
