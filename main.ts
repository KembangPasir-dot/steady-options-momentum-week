// Sandbox entrypoint for predicted-options-all-week-01
// (Steady Options Momentum). The live bot runs on the entrant's own
// machine; the sandbox program only copies the bind receipt to the
// output directory, as the race rules state.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";

const botDir = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
const candidates = [`${botDir}/PREDICTED.json`, "PREDICTED.json", "../PREDICTED.json"];
const source = candidates.find((path) => existsSync(path));
if (!source) {
  throw new Error("PREDICTED.json not found beside the entrypoint");
}
mkdirSync(outputDir, { recursive: true });
copyFileSync(source, `${outputDir}/PREDICTED.json`);
console.log(`copied ${source} to ${outputDir}/PREDICTED.json`);
