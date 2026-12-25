// npm run embed-report -- <file.pdf>: copy your free report PDF into src/report-pdf.mjs as base64, so the same
// bytes ship with the Worker bundle and with self-host (a plain module works in both; no asset binding).
// This repo ships a one-line placeholder PDF. Run this with your own file before you offer a report.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

const src = process.argv[2];
if (!src) { console.error("Usage: npm run embed-report -- <file.pdf>"); process.exit(1); }
const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "report-pdf.mjs");
const bytes = readFileSync(src);
const sha = createHash("sha256").update(bytes).digest("hex");
writeFileSync(OUT, `// Made by scripts/embed-report.mjs. Do not edit by hand.
export const REPORT_PDF = { name: ${JSON.stringify(basename(src))}, mime: "application/pdf", bytes: ${bytes.length}, sha256: "${sha}",
  b64: "${bytes.toString("base64")}" };
`);
console.log(`Wrote src/report-pdf.mjs: ${bytes.length} bytes, sha256 ${sha.slice(0, 12)}`);
