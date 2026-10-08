import type { BrowserContext, Route } from "playwright";
import { analyzeLog } from "./logger";

/** Домены рекламы/аналитики — не страницы сайта, не грузим в Playwright. */
const BLOCKED_HOST_SUFFIXES = [
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "google-analytics.com",
  "analytics.google.com",
  "googletagmanager.com",
  "facebook.net",
  "facebook.com",
  "linkedin.com",
  "licdn.com",
  "px.ads.linkedin.com",
  "hotjar.com",
  "segment.io",
  "segment.com",
  "mixpanel.com",
  "clarity.ms",
  "taboola.com",
  "outbrain.com",
  "adservice.google.com",
  "amazon-adsystem.com",
  "scorecardresearch.com",
  "quantserve.com",
  "cloudflareinsights.com",
];

export function isTrackingOrAdUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return BLOCKED_HOST_SUFFIXES.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`),
    );
  } catch {
    return false;
  }
}

/** Не засорять лог предупреждениями по заблокированной/рекламной сети. */
export function shouldLogRequestFailure(url: string): boolean {
  return !isTrackingOrAdUrl(url);
}

export async function attachTrackerBlocking(context: BrowserContext): Promise<void> {
  await context.route("**/*", async (route: Route) => {
    if (isTrackingOrAdUrl(route.request().url())) {
      await route.abort();
      return;
    }
    await route.continue();
  });
  analyzeLog("playwright: блокировка запросов к рекламе/аналитике (doubleclick, LinkedIn, GA, …)");
}
