import {execFileSync} from "node:child_process";
import {readFileSync, statSync} from "node:fs";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {gzipSync} from "node:zlib";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const esbuildBin = join(root, "node_modules/.bin", process.platform === "win32" ? "esbuild.cmd" : "esbuild");
const entry = join(root, "packages/doc-sync-widget/src/cdn-entry.ts");
const outFile = join(root, "packages/doc-sync-widget/dist/cdn.js");

execFileSync(
    esbuildBin,
    [
        entry,
        "--bundle",
        "--format=esm",
        "--platform=browser",
        "--target=es2022",
        "--minify",
        `--outfile=${outFile}`,
    ],
    {cwd: root, stdio: "inherit"},
);

const rawBytes = statSync(outFile).size;
const gzBytes = gzipSync(readFileSync(outFile)).length;
console.log(
    `Built CDN widget bundle: packages/doc-sync-widget/dist/cdn.js (${(rawBytes / 1024).toFixed(1)} KB raw, ${(gzBytes / 1024).toFixed(1)} KB gzip)`,
);
