// Exercise the packed package with real framework packages outside the project.
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = await mkdtemp(join(tmpdir(), "schemora-app-"));
const app = join(dir, "app");
function run(cwd: string, ...cmd: string[]) {
  const result = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) throw Error(`${cmd.join(" ")} failed`);
}
try {
  await cp("test/integration", app, {
    recursive: true,
    filter: (src) => !src.includes("node_modules"),
  });
  run(process.cwd(), process.execPath, "pm", "pack", "--destination", dir);
  const tgz = (await readdir(dir)).find((x) => x.endsWith(".tgz"));
  if (!tgz) throw Error("Missing packed artifact");
  run(app, process.execPath, "install", "--frozen-lockfile", "--ignore-scripts");
  run(app, process.execPath, "add", join(dir, tgz), "--ignore-scripts");
  run(app, "node", "system.mjs");
  run(app, process.execPath, "system.mjs");
} finally {
  await rm(dir, { recursive: true, force: true });
}
