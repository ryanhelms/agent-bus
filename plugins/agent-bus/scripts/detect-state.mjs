import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import {
  EXPECTED_WIRE_VERSION,
  MIN_BINARY_VERSION,
  isWorkspaceOrUnsafePath,
  resolveTrustedBinary,
} from "./locate-binary.mjs";

export function mapPlatformArch(platform = process.platform, arch = process.arch) {
  const goosMap = {
    darwin: "darwin",
    linux: "linux",
    win32: "windows",
  };
  const goarchMap = {
    x64: "amd64",
    arm64: "arm64",
  };
  return {
    goos: goosMap[platform] || platform,
    goarch: goarchMap[arch] || arch,
  };
}

export function isTruthyEnv(val) {
  const s = String(val ?? "").trim().toLowerCase();
  return s !== "" && s !== "0" && s !== "false" && s !== "no";
}

export function isAutoSetupDisabled(env = process.env) {
  if (isTruthyEnv(env.AGENT_BUS_NO_AUTO_SETUP)) {
    return true;
  }
  if (isTruthyEnv(env.AGENT_BUS_AUTO_SETUP)) {
    return false;
  }
  for (const key of ["CI", "GITHUB_ACTIONS", "BUILDKITE", "GITLAB_CI"]) {
    if (isTruthyEnv(env[key])) {
      return true;
    }
  }
  return false;
}

export function resolveHome(env = process.env) {
  return env.HOME || env.USERPROFILE || homedir();
}

export function defaultConfigPath(env = process.env, profile = "") {
  const home = resolveHome(env);
  let base;
  if (env.AGENT_BUS_CONFIG) {
    base = env.AGENT_BUS_CONFIG;
  } else if (env.XDG_CONFIG_HOME) {
    base = join(env.XDG_CONFIG_HOME, "agent-bus", "config.json");
  } else if (process.platform === "win32" && env.APPDATA) {
    base = join(env.APPDATA, "agent-bus", "config.json");
  } else {
    base = join(home, ".config", "agent-bus", "config.json");
  }
  if (profile) {
    return join(dirname(base), "profiles", `${profile}.json`);
  }
  return base;
}

export function defaultStateRoot(env = process.env) {
  const home = resolveHome(env);
  if (env.XDG_STATE_HOME) {
    return join(env.XDG_STATE_HOME, "agent-bus");
  }
  if (process.platform === "win32") {
    const localApp = env.LOCALAPPDATA || join(home, "AppData", "Local");
    return join(localApp, "agent-bus");
  }
  return join(home, ".local", "state", "agent-bus");
}

export function defaultInstallDir(env = process.env, cwd = process.cwd()) {
  if (env.AGENT_BUS_INSTALL_DIR && isAbsolute(env.AGENT_BUS_INSTALL_DIR)) {
    return env.AGENT_BUS_INSTALL_DIR;
  }
  const home = resolveHome(env);
  if (process.platform === "win32") {
    const localApp = env.LOCALAPPDATA || join(home, "AppData", "Local");
    return join(localApp, "agent-bus", "bin");
  }
  const candidate = join(home, ".local", "bin");
  const checkTarget = existsSync(candidate) ? candidate : existsSync(home) ? home : null;
  if (!checkTarget || !isWorkspaceOrUnsafePath(checkTarget, cwd, env)) {
    return candidate;
  }
  return join(home, ".local", "share", "agent-bus", "bin");
}

export function isDirOnPath(dir, env = process.env) {
  const target = resolve(dir);
  const entries = String(env.PATH || "").split(delimiter);
  return entries.some((entry) => entry && isAbsolute(entry) && resolve(entry) === target);
}

function readJSONSafe(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function firstNatsUrl(cfg) {
  if (!cfg || typeof cfg !== "object") return "";
  const adapters = cfg.adapters && typeof cfg.adapters === "object" ? cfg.adapters : {};
  for (const [name, ad] of Object.entries(adapters)) {
    if (!ad || typeof ad !== "object") continue;
    const tp = ad.type || name;
    if (tp !== "nats") continue;
    if (typeof ad.server === "string" && ad.server.trim()) return ad.server.trim();
    if (Array.isArray(ad.servers)) {
      const hit = ad.servers.find((s) => typeof s === "string" && s.trim());
      if (hit) return hit.trim();
    }
  }
  return "";
}

function isLoopbackUrl(raw) {
  if (!raw) return true;
  try {
    const u = new URL(raw);
    const host = (u.hostname || "").toLowerCase();
    return host === "" || host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return true;
  }
}

/**
 * Inspect local machine state (<150ms, offline, zero writes) to decide whether
 * Agent Bus is already ready or which first-run setup actions are required.
 */
export function detectState({
  env = process.env,
  cwd = process.cwd(),
  profile = env.AGENT_BUS_PROFILE || "",
  expectedWireVersion = EXPECTED_WIRE_VERSION,
  minVersion = MIN_BINARY_VERSION,
} = {}) {
  const { goos, goarch } = mapPlatformArch();
  const installDir = defaultInstallDir(env, cwd);
  const configPath = defaultConfigPath(env, profile);
  const cfgDoc = readJSONSafe(configPath);
  const stateRoot =
    (cfgDoc && typeof cfgDoc.root === "string" && cfgDoc.root.trim()) ||
    defaultStateRoot(env);

  const onboardingPath = join(stateRoot, "onboarding.json");
  const onboardingDoc = readJSONSafe(onboardingPath);
  const servicePath = join(stateRoot, "service.json");
  const serviceDoc = readJSONSafe(servicePath);

  const binary = resolveTrustedBinary({ env, cwd, expectedWireVersion, minVersion });
  const routes = Array.isArray(cfgDoc?.routes) ? cfgDoc.routes.map(String) : [];
  const natsUrl = firstNatsUrl(cfgDoc);
  const isExternalNats = Boolean(natsUrl && !isLoopbackUrl(natsUrl));
  const serviceHealthy = Boolean(
    serviceDoc &&
      serviceDoc.running === true &&
      serviceDoc.healthy === true &&
      serviceDoc.draining !== true,
  );

  let state = "ready";
  const recommendedActions = [];

  if (!binary.ok) {
    const incompatible = (binary.rejected || []).some(
      (r) =>
        String(r.reason || "").includes("wire_version") ||
        String(r.reason || "").includes("< required min"),
    );
    state = incompatible ? "incompatible_binary" : "missing_binary";
    recommendedActions.push(
      `Install signed agent-bus (>= ${minVersion}, wire ${expectedWireVersion}) into ${installDir}`,
      "Run agent-bus setup --mode auto",
    );
  } else if (cfgDoc && routes.includes("nats")) {
    if (isExternalNats || serviceHealthy) {
      state = "ready";
    } else {
      state = "service_stopped";
      recommendedActions.push("Start local Agent Bus service via agent-bus setup --mode service");
    }
  } else if (
    (cfgDoc && routes.length > 0) ||
    (onboardingDoc && onboardingDoc.mode === "local")
  ) {
    state = "ready";
  } else if (serviceHealthy) {
    state = "ready";
  } else {
    state = "unconfigured";
    recommendedActions.push("Run agent-bus setup --mode auto to provision local NATS service or local fallback");
  }

  return {
    state,
    ready: state === "ready",
    platform: process.platform,
    arch: process.arch,
    goos,
    goarch,
    autoSetupDisabled: isAutoSetupDisabled(env),
    installDir,
    onPath: isDirOnPath(installDir, env),
    configPath,
    stateRoot,
    onboardingPath,
    servicePath,
    binary: {
      ok: binary.ok,
      binPath: binary.binPath || null,
      version: binary.version || null,
      wireVersion: binary.wireVersion || null,
      reason: binary.reason || null,
      rejected: binary.rejected || [],
    },
    config: {
      exists: Boolean(cfgDoc),
      routes,
      natsUrl: natsUrl || null,
      isExternalNats,
    },
    onboarding: {
      exists: Boolean(onboardingDoc),
      mode: onboardingDoc?.mode || null,
      version: onboardingDoc?.version || null,
      completedAt: onboardingDoc?.completed_at || null,
    },
    service: {
      exists: Boolean(serviceDoc),
      running: Boolean(serviceDoc?.running),
      healthy: serviceHealthy,
      draining: Boolean(serviceDoc?.draining),
      mode: serviceDoc?.mode || null,
      natsUrl: serviceDoc?.nats_url || null,
    },
    recommendedActions,
  };
}
