import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const readJson = (name) => JSON.parse(readFileSync(join(agentDir, name), "utf8"));
const report = (message, ok, required = true) => {
  console.log(`${ok ? "OK" : required ? "FAIL" : "WARN"}  ${message}`);
  if (!ok && required) process.exitCode = 1;
};

try {
  const settings = readJson("settings.json");
  const { providers = {} } = readJson("models.json");
  const selected = `${settings.defaultProvider}/${settings.defaultModel}`;
  const local = Object.entries(providers).flatMap(([provider, config]) => {
    if (typeof config.baseUrl !== "string") return [];
    const url = new URL(config.baseUrl);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return [];
    return (config.models ?? []).map(({ id }) => ({ name: `${provider}/${id}`, id, url: new URL(url) }));
  });
  report(`Default model configured locally: ${selected}`, local.some(({ name }) => name === selected));
  for (const { name, id, url } of local) {
    if (name !== selected && !settings.enabledModels?.includes(name)) continue;
    url.pathname = `${url.pathname.replace(/\/$/, "")}/models`;
    let available = false;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2500), redirect: "error" });
      if (response.ok) {
        const body = await response.json();
        available = Array.isArray(body.data) && body.data.some((model) => model.id === id);
      }
    } catch {
      // The model may be stopped or the endpoint unreachable.
    }
    report(`${name} at ${url.host}`, available, name === selected);
  }

  for (const [pkg, entry] of [["pi-web-access", "dist"], ["pi-lens", "dist/index.js"]]) {
    report(`Subagent extension entry exists: ${pkg}`, existsSync(join(agentDir, "npm", "node_modules", pkg, entry)));
  }

  const currentVersion = join(agentDir, "install", "current-version");
  if (existsSync(currentVersion)) {
    const version = readFileSync(currentVersion, "utf8").trim();
    if (!/^[a-zA-Z0-9][\w.-]*$/.test(version)) throw new Error("Invalid managed Pi version");
    const moduleRoot = join(agentDir, "install", "releases", version, "node_modules");
    const patch = fileURLToPath(new URL("./patch-pi-tui.cjs", import.meta.url));
    const check = spawnSync(process.execPath, [patch, moduleRoot, "--check"], { stdio: "inherit" });
    if (check.status !== 0) process.exitCode = 1;
  } else {
    report("Managed Pi release undetected. Check the CLI compositor manually.", false, false);
  }
} catch (error) {
  report(`Could not inspect Pi configuration: ${error.message}`, false);
}
