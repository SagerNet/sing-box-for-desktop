import { app } from "electron";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { secureApplicationUserData } from "./userDataSecurity";

export function configureApplicationPaths(developmentUserDataPath: string) {
  const userDataPath = developmentUserDataPath || join(app.getPath("appData"), "sing-box");
  const sessionDataPath = join(userDataPath, "session");
  const crashDumpsPath = join(userDataPath, "crash_dumps");
  secureApplicationUserData(userDataPath);
  mkdirSync(sessionDataPath, { recursive: true, mode: 0o700 });
  mkdirSync(crashDumpsPath, { recursive: true, mode: 0o700 });
  app.setPath("userData", userDataPath);
  app.setPath("sessionData", sessionDataPath);
  app.setPath("crashDumps", crashDumpsPath);
}
