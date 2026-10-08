/** Общие настройки Playwright — чёткие скрины (2× плотность пикселей). */
export const BROWSER_VIEWPORT_WIDTH = 1440;
export const BROWSER_VIEWPORT_HEIGHT = 694;
export const BROWSER_DEVICE_SCALE_FACTOR = 2;

export const CHROME_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

export function createBrowserContextOptions() {
  return {
    viewport: {
      width: BROWSER_VIEWPORT_WIDTH,
      height: BROWSER_VIEWPORT_HEIGHT,
    },
    deviceScaleFactor: BROWSER_DEVICE_SCALE_FACTOR,
    userAgent: CHROME_USER_AGENT,
    locale: "en-US",
  };
}
