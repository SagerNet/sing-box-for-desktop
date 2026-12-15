import { lstatSync, mkdirSync } from "node:fs";

function secureLinuxApplicationUserData(userDataPath: string): void {
  const userId = process.getuid?.();
  if (userId === undefined) {
    throw new Error("the current Linux user ID is unavailable");
  }
  process.umask(0o077);
  mkdirSync(userDataPath, { recursive: true, mode: 0o700 });
  const rootInfo = lstatSync(userDataPath);
  if (
    !rootInfo.isDirectory() ||
    rootInfo.isSymbolicLink() ||
    rootInfo.uid !== userId ||
    (rootInfo.mode & 0o077) !== 0
  ) {
    throw new Error(
      "the sing-box user data path is not a private directory owned by the current user",
    );
  }
}

export function secureApplicationUserData(userDataPath: string): void {
  if (process.platform === "linux") {
    secureLinuxApplicationUserData(userDataPath);
    return;
  }
  mkdirSync(userDataPath, { recursive: true });
}
