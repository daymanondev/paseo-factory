import { resolveStoreReleaseCapability } from "./store-release-capability.ts";

export const STORE_UI_DENIAL = "Use official store APIs through Factory. For Console-only work, stop and send the Owner a link, steps and values.";

// A desktop-control session can reuse an authenticated tab without passing a URL.
export function isDesktopControlTool(name: string, mcp?: { server?: string; tool?: string }): boolean {
  return [name, mcp?.server, mcp?.tool].some(value => typeof value === "string" &&
    /(?:^|[.:/_-])(?:(?:cua|node)[_-]repl|computer[_-]use|browser|playwright|puppeteer|chrome[_-]devtools|desktop[_-]control)(?:$|[.:/_-])/i.test(value));
}

export function isStoreUiCommand(command: string, projectRoot: string): boolean {
  if (/(?:^|[\s/;&|"'(])(?:open|xdg-open|start|webbrowser|chrome|chromium|safari|firefox|playwright|puppeteer)\b[^\n]*(?:appstoreconnect\.apple\.com|play\.google\.com\/console|developer\.apple\.com\/account)/i.test(command)) return true;
  return /\b(?:osascript|automator|open\s+-a)\b[^\n]*(?:Chrome|Safari|System Events|Firefox)/i.test(command)
    && resolveStoreReleaseCapability({ projectRoot }).isMobile;
}
