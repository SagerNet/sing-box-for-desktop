import type { Interceptor } from "@connectrpc/connect";
import { app } from "electron";

import { DESKTOP_LANGUAGES, resolveDesktopLanguage, translateDesktop } from "../shared/translations";
import type { DesktopLanguage, DesktopMessageKey } from "../shared/translations";
import { preferenceSnapshot } from "./database";

export function systemLanguage(): DesktopLanguage {
  return resolveDesktopLanguage(app.getPreferredSystemLanguages());
}

export function desktopLanguage(): DesktopLanguage {
  const language = preferenceSnapshot(["language"]).language;
  return DESKTOP_LANGUAGES.find((value) => value === language) ?? systemLanguage();
}

export function localize(key: DesktopMessageKey, params?: Record<string, string | number>): string {
  return translateDesktop(desktopLanguage(), key, params);
}

export const localeInterceptor: Interceptor = (next) => async (request) => {
  if (!request.header.has("accept-language")) {
    request.header.set("accept-language", desktopLanguage());
  }
  return next(request);
};
