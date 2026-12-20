import { BrowserWindow, ipcMain, session, shell } from "electron";
import type { Cookie, Cookies, Event, WebContents } from "electron";

import { VPN_BROWSER_AUTHENTICATE, VPN_BROWSER_CANCEL } from "../shared/ipc";
import type { VPNBrowserRequest, VPNBrowserResult } from "../shared/ipc";
import { localize } from "./locale";

let activeAuthentication: {
  browserSessionID: string;
  ownerWebContentsID: number;
  cancel: () => void;
} | null = null;

type BrowserMode = VPNBrowserRequest["mode"];
type ModeOptions<Mode extends BrowserMode["case"]> = Extract<BrowserMode, { case: Mode }>["value"];

interface BrowserCapture {
  prepare?(): Promise<void>;
  attach?(contents: WebContents): void;
  onNavigate?(url: string): boolean;
  onHeaders?(headers: Record<string, string[]>): void;
  close?(): void;
}

function createCapture(
  request: VPNBrowserRequest,
  store: Cookies,
  finish: (result: VPNBrowserResult) => void,
  fail: (error: unknown) => void,
): BrowserCapture {
  const { mode } = request;
  switch (mode.case) {
    case "callback":
      return {
        onNavigate(url) {
          if (!mode.value.prefixes.some((prefix) => url.startsWith(prefix))) return false;
          finish({ finalURL: url, cookies: [], headers: [] });
          return true;
        },
      };
    case "cookies":
      return captureCookies(store, request.url, mode.value, finish, fail);
    case "headers":
      return captureHeaders(mode.value, finish);
  }
}

function cookieKey(cookie: Cookie) {
  return [cookie.name, cookie.domain, cookie.path].join("\0");
}

function captureCookies(
  store: Cookies,
  loginURL: string,
  request: ModeOptions<"cookies">,
  finish: (result: VPNBrowserResult) => void,
  fail: (error: unknown) => void,
): BrowserCapture {
  const { finalURL, names, earlyNames } = request;
  const requested = new Set([...names, ...earlyNames]);
  const finalPages = new Set<WebContents>();
  const updates = new Map<string, number>();
  let prepared = false;
  let sequence = 0;

  async function collect() {
    if (finalURL && !finalPages.size) return;
    const snapshot = ++sequence;
    const [preferred, all] = await Promise.all([
      store.get({ url: finalURL || loginURL }),
      finalURL ? store.get({}) : [],
    ]);
    if (sequence !== snapshot || (finalURL && !finalPages.size)) return;

    const newest = (cookies: Cookie[], name: string) => {
      let selected: Cookie | undefined;
      for (const cookie of cookies) {
        if (cookie.name !== name || !cookie.value) continue;
        if (!selected || (updates.get(cookieKey(cookie)) ?? 0) > (updates.get(cookieKey(selected)) ?? 0)) {
          selected = cookie;
        }
      }
      return selected;
    };
    const cookies = names.flatMap((name) => {
      const cookie = newest(preferred, name) ?? newest(all, name);
      return cookie ? [{ name, value: cookie.value }] : [];
    });
    if (cookies.length === names.length) finish({ finalURL, cookies, headers: [] });
  }

  function changed(_event: Event, cookie: Cookie, _cause: string, removed: boolean) {
    if (!prepared || !requested.has(cookie.name)) return;
    if (removed) {
      updates.delete(cookieKey(cookie));
    } else if (cookie.value && earlyNames.includes(cookie.name)) {
      finish({ finalURL: "", cookies: [{ name: cookie.name, value: cookie.value }], headers: [] });
      return;
    } else {
      updates.set(cookieKey(cookie), ++sequence);
    }
    void collect().catch(fail);
  }

  store.on("changed", changed);
  return {
    async prepare() {
      for (const cookie of await store.get(finalURL ? {} : { url: loginURL })) {
        if (!requested.has(cookie.name)) continue;
        const domain = cookie.domain?.replace(/^\./, "");
        if (!domain) continue;
        const url = `${cookie.secure ? "https" : "http"}://${domain}${cookie.path || "/"}`;
        await store.remove(url, cookie.name);
      }
      prepared = true;
    },
    attach(contents: WebContents) {
      if (!finalURL) return;
      contents.on("did-start-navigation", (event) => {
        if (event.isMainFrame) finalPages.delete(contents);
      });
      contents.on("did-finish-load", () => {
        if (contents.getURL() !== finalURL) return;
        finalPages.add(contents);
        void collect().catch(fail);
      });
      contents.on("destroyed", () => finalPages.delete(contents));
    },
    close() {
      store.off("changed", changed);
      finalPages.clear();
    },
  };
}

function captureHeaders(
  request: ModeOptions<"headers">,
  finish: (result: VPNBrowserResult) => void,
): BrowserCapture {
  const required = request.required.map((name) => name.toLowerCase());
  const alternatives = request.alternatives.map((name) => name.toLowerCase());
  const requested = new Set([...required, ...alternatives]);
  const collected = new Map<string, { name: string; values: string[] }>();
  const received = (name: string) => collected.has(name);
  return {
    onHeaders(headers) {
      for (const [name, values] of Object.entries(headers)) {
        const key = name.toLowerCase();
        if (requested.has(key) && values.some((value) => value.trim() !== "")) {
          collected.set(key, { name, values });
        }
      }
      if (required.every(received) && (!alternatives.length || alternatives.some(received))) {
        finish({ finalURL: "", cookies: [], headers: [...collected.values()] });
      }
    },
  };
}

function isAllowedNavigationURL(value: string): boolean {
  const scheme = URL.parse(value)?.protocol;
  return scheme === "http:" || scheme === "https:" || scheme === "data:" ||
    scheme === "about:" || scheme === "blob:";
}

function authenticate(
  parent: BrowserWindow,
  browserSessionID: string,
  request: VPNBrowserRequest,
): Promise<VPNBrowserResult | null> {
  if (activeAuthentication !== null) {
    throw new Error("another VPN browser authentication is already active");
  }
  const scheme = new URL(request.url).protocol;
  if (scheme !== "http:" && scheme !== "https:" && scheme !== "data:") {
    throw new Error(`unsupported VPN browser URL scheme: ${scheme}`);
  }
  const partition = `persist:openconnect-browser-${request.storageID}`;
  const browserSession = session.fromPartition(partition);
  const webPreferences = { partition, contextIsolation: true, sandbox: true, nodeIntegration: false };
  const windows = new Set<BrowserWindow>();
  let closed = false;

  return new Promise<VPNBrowserResult | null>((resolve, reject) => {
    const capture = createCapture(request, browserSession.cookies, finish, fail);

    function close() {
      closed = true;
      activeAuthentication = null;
      capture.close?.();
      browserSession.webRequest.onHeadersReceived(null);
      for (const window of windows) {
        if (!window.isDestroyed()) window.close();
      }
    }

    function finish(result: VPNBrowserResult | null) {
      if (closed) return;
      close();
      resolve(result);
    }

    function fail(error: unknown) {
      if (closed) return;
      close();
      reject(error);
    }

    function onNavigate(event: Event<{ isMainFrame: boolean; url: string }>) {
      if (!event.isMainFrame) return;
      if (capture.onNavigate?.(event.url)) {
        event.preventDefault();
      } else if (!isAllowedNavigationURL(event.url)) {
        event.preventDefault();
        fail(new Error(`VPN browser blocked navigation to ${event.url}`));
      }
    }

    function attach(window: BrowserWindow, root: BrowserWindow) {
      windows.add(window);
      const contents = window.webContents;
      capture.attach?.(contents);
      contents.setWindowOpenHandler(({ url }) => {
        if (capture.onNavigate?.(url)) return { action: "deny" };
        if (isAllowedNavigationURL(url)) {
          return {
            action: "allow",
            overrideBrowserWindowOptions: { parent: root, autoHideMenuBar: true, webPreferences },
          };
        }
        const scheme = URL.parse(url)?.protocol;
        if (scheme === "mailto:" || scheme === "tel:") {
          void shell.openExternal(url).catch(fail);
        } else {
          fail(new Error(`VPN browser blocked popup navigation to ${url}`));
        }
        return { action: "deny" };
      });
      contents.on("will-navigate", onNavigate);
      contents.on("will-redirect", onNavigate);
      contents.on("did-create-window", (popup) => attach(popup, root));
      contents.on("render-process-gone", (_event, details) => {
        fail(new Error(`VPN browser process stopped: ${details.reason}`));
      });
      contents.on("did-fail-load", (_event, code, message, url, isMainFrame) => {
        if (isMainFrame && code !== -3) {
          fail(new Error(`VPN browser navigation failed for ${url}: ${message}`));
        }
      });
      window.on("closed", () => {
        windows.delete(window);
        if (window === root) finish(null);
      });
    }

    async function open() {
      if (capture.prepare) {
        await capture.prepare();
        if (closed) return;
      }
      browserSession.webRequest.onHeadersReceived({ urls: ["*://*/*"] }, (details, callback) => {
        if (details.resourceType === "mainFrame") {
          if (details.statusCode >= 400) {
            fail(new Error(`VPN browser navigation failed for ${details.url}: HTTP ${details.statusCode}`));
          } else {
            capture.onHeaders?.(details.responseHeaders ?? {});
          }
        }
        callback({ responseHeaders: details.responseHeaders });
      });
      const window = new BrowserWindow({
        parent,
        width: 980,
        height: 760,
        minWidth: 640,
        minHeight: 480,
        show: false,
        title: localize("{protocol} Authentication", { protocol: request.protocolName }),
        autoHideMenuBar: true,
        webPreferences,
      });
      attach(window, window);
      window.once("ready-to-show", () => window.show());
      await window.loadURL(request.url);
    }

    activeAuthentication = {
      browserSessionID,
      ownerWebContentsID: parent.webContents.id,
      cancel: () => finish(null),
    };
    void open().catch(fail);
  });
}

export function registerVPNBrowser() {
  ipcMain.handle(
    VPN_BROWSER_AUTHENTICATE,
    (event, browserSessionID: string, request: VPNBrowserRequest) => {
      const parent = BrowserWindow.fromWebContents(event.sender);
      if (!parent) throw new Error("VPN browser authentication requires an application window");
      return authenticate(parent, browserSessionID, request);
    },
  );
  ipcMain.on(VPN_BROWSER_CANCEL, (event, browserSessionID: string) => {
    if (
      activeAuthentication?.browserSessionID === browserSessionID &&
      activeAuthentication.ownerWebContentsID === event.sender.id
    ) {
      activeAuthentication.cancel();
    }
  });
}
