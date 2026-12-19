import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { execFileSync } from "node:child_process";

// Builds dist/health-chat.zip: production dependencies, compiled server, public pages, and the index.js entry.
// Web Functions start index.js, which imports dist/server.js.
const root = resolve(import.meta.dirname, "..");
const output = resolve(root, "dist", "health-chat.zip");
const staging = mkdtempSync(resolve(root, ".package-"));
const linuxPackages = [
  "@duckdb/node-bindings-linux-x64",
  "@napi-rs/canvas-linux-x64-gnu",
];
try {
  mkdirSync(dirname(output), { recursive: true });
  rmSync(output, { force: true });
  for (const file of ["package.json", "package-lock.json"]) cpSync(resolve(root, file), resolve(staging, file));
  execFileSync("npm", ["ci", "--omit=dev", "--ignore-scripts"], { cwd: staging, stdio: "inherit" });
  for (const [scope, keep] of [
    ["@duckdb", new Set(["node-bindings", "node-bindings-linux-x64"])],
    ["@napi-rs", new Set(["canvas", "canvas-linux-x64-gnu"])],
  ]) {
    const scopeDir = resolve(staging, "node_modules", scope);
    if (!existsSync(scopeDir)) continue;
    for (const entry of readdirSync(scopeDir)) {
      if (entry.startsWith(scope === "@duckdb" ? "node-bindings-" : "canvas-") && !keep.has(entry)) {
        rmSync(resolve(scopeDir, entry), { recursive: true, force: true });
      }
    }
  }
  for (const bindingPackage of linuxPackages) {
    const bindingDir = resolve(staging, "node_modules", bindingPackage);
    if (existsSync(bindingDir)) continue;
    const lock = JSON.parse(readFileSync(resolve(root, "package-lock.json"), "utf8"));
    const locked = lock.packages?.[`node_modules/${bindingPackage}`];
    if (!locked?.version) throw new Error(`${bindingPackage} must be pinned in package-lock.json`);
    const packages = mkdtempSync(resolve(root, ".package-linux-"));
    try {
      const tarballName = execFileSync("npm", [
        "pack", `${bindingPackage}@${locked.version}`, "--pack-destination", packages, "--silent",
      ], { cwd: root, encoding: "utf8" }).trim();
      const tarball = resolve(packages, tarballName);
      mkdirSync(bindingDir, { recursive: true });
      execFileSync("tar", ["-xzf", tarball, "--strip-components=1", "-C", bindingDir], { stdio: "inherit" });
    } finally {
      rmSync(packages, { recursive: true, force: true });
    }
  }
  cpSync(resolve(root, "dist"), resolve(staging, "dist"), {
    recursive: true,
    filter: (source) => !source.endsWith(".zip"),
  });
  cpSync(resolve(root, "public"), resolve(staging, "public"), { recursive: true });
  writeFileSync(
    resolve(staging, "index.js"),
    'if (process.env.APP_MODE === "apple-sync") await import("./dist/apple-sync-server.js"); else await import("./dist/server.js");\n',
    { mode: 0o644 },
  );
  execFileSync("zip", ["-q", "-r", output, "."], { cwd: staging, stdio: "inherit" });
  console.info(`Created ${output}`);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
