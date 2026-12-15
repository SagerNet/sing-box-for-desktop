import { desktopLanguage } from "./locale";

export function userAgent(): string {
  return `SFL (sing-box ${__APP_VERSION__}; language ${desktopLanguage().replaceAll("-", "_")})`;
}
