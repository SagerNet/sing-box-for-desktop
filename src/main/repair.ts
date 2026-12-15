import { app, ipcMain } from "electron";
import { execFile } from "node:child_process";
import { join } from "node:path";

import { SETUP_CALL } from "../shared/ipc";
import type { ProfilesResult } from "../shared/ipc";

const PKEXEC_EXIT_CODE_CANCELLED = 126;

export function daemonBinaryPath(): string {
  const binaryName = "sing-box-daemon";
  if (app.isPackaged) {
    return join(process.resourcesPath, "daemon", binaryName);
  }
  return join(app.getAppPath(), "bin", binaryName);
}

function runDaemonBinary(
  commandArguments: string[],
): Promise<{ exitCode: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      daemonBinaryPath(),
      commandArguments,
      { timeout: 10000 },
      (error, stdout) => {
        if (error && typeof error.code !== "number") {
          reject(error);
          return;
        }
        resolve({ exitCode: error === null ? 0 : (error.code as number), stdout });
      },
    );
  });
}

let cachedBundledVersion: Promise<string | null> | null = null;

export function bundledDaemonVersion(): Promise<string | null> {
  cachedBundledVersion ??= (async () => {
    try {
      const result = await runDaemonBinary(["version"]);
      if (result.exitCode !== 0) {
        return null;
      }
      const versionLine = result.stdout
        .split("\n")
        .find((line) => line.startsWith("sing-box-daemon version "));
      return versionLine?.slice("sing-box-daemon version ".length).trim() || null;
    } catch {
      return null;
    }
  })();
  return cachedBundledVersion;
}

export type ServiceProbeResult = "not-installed" | "not-running" | "running" | null;

export async function probeService(): Promise<ServiceProbeResult> {
  if (process.platform !== "linux") {
    return null;
  }
  try {
    const result = await runDaemonBinary(["service", "status"]);
    switch (result.exitCode) {
      case 0:
        return "running";
      case 2:
        return "not-running";
      case 3:
        return "not-installed";
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function repair(action: "restart" | "start"): Promise<boolean> {
  if (process.platform !== "linux") {
    throw new Error("service repair is not supported on this platform");
  }
  return new Promise((resolve, reject) => {
    execFile(
      "pkexec",
      [daemonBinaryPath(), "service", action],
      { timeout: 120000 },
      (error, _stdout, stderr) => {
        if (error === null) {
          resolve(true);
          return;
        }
        if (error.code === PKEXEC_EXIT_CODE_CANCELLED) {
          resolve(false);
          return;
        }
        if (error.code === "ENOENT") {
          reject(new Error("failed to launch the elevated service command"));
          return;
        }
        if (typeof error.code !== "number") {
          reject(error);
          return;
        }
        const message = stderr
          .split("\n")
          .map((line) => line.trim())
          .find((line) => line !== "");
        reject(new Error(message ?? `service ${action} failed with exit code ${error.code}`));
      },
    );
  });
}

export function registerSetup(onRepaired: () => void) {
  const handlers: Record<string, () => Promise<boolean>> = {
    repairInstall: () => repair("restart"),
    repairStart: () => repair("start"),
  };
  ipcMain.handle(SETUP_CALL, async (_event, method: string): Promise<ProfilesResult> => {
    const handler = handlers[method];
    if (!handler) {
      return { ok: false, error: `unknown setup method: ${method}` };
    }
    try {
      const repaired = await handler();
      if (repaired) {
        onRepaired();
      }
      return { ok: true, value: repaired };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
