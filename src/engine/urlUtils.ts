import { isTrackingOrAdUrl } from "./blockTrackers";

const SKIP_PATH_EXT =
  /\.(pdf|zip|rar|7z|png|jpe?g|gif|webp|svg|ico|mp4|webm|mp3|wav|woff2?|ttf|eot|css|js|json|xml)$/i;

/** Нормализует URL страницы (без hash, без лишнего слэша в конце пути). */
export function normalizePageUrl(raw: string, base?: string): string | null {
  try {
    const u = base ? new URL(raw.trim(), base) : new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.href;
  } catch {
    return null;
  }
}

export function getSiteOrigin(url: string): string {
  return new URL(url).origin;
}

export function isSameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/** Ссылки для обхода сайта: тот же origin, без файлов и служебных схем. */
export function shouldIncludeCrawlUrl(url: string, origin: string): boolean {
  if (isTrackingOrAdUrl(url)) return false;
  if (!isSameOrigin(url, origin)) return false;
  try {
    const u = new URL(url);
    const path = u.pathname.toLowerCase();
    if (SKIP_PATH_EXT.test(path)) return false;
    if (path.includes("/wp-admin") || path.includes("/wp-json")) return false;
    return true;
  } catch {
    return false;
  }
}
