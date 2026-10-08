import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const DEFAULT_BUCKET = "decomposer-mcp";
const DEFAULT_REGION = "fra1";
const DEFAULT_ENDPOINT = "https://fra1.digitaloceanspaces.com";

type S3Settings = {
  accessKey: string;
  secretKey: string;
  bucket: string;
  region: string;
  endpoint: string;
};

function envValue(...names: string[]): string {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return "";
}

/**
 * Ключи Spaces из окружения. Оба пустые — кэш на диске.
 * Задан только один — ошибка, чтобы запись не ушла молча в локальную папку.
 * DO_STORAGE_* — имена секретов в Infisical; на процесс они попадают как есть.
 */
export function s3Settings(): S3Settings | null {
  const accessKey = envValue("SECTION_S3_ACCESS_KEY", "DO_STORAGE_KEY");
  const secretKey = envValue("SECTION_S3_SECRET_KEY", "DO_STORAGE_SECRET");
  if (!accessKey && !secretKey) return null;
  if (!accessKey || !secretKey) {
    throw new Error(
      "Set both DO_STORAGE_KEY and DO_STORAGE_SECRET (or SECTION_S3_ACCESS_KEY and SECTION_S3_SECRET_KEY), or neither to keep the cache on local disk.",
    );
  }
  const bucket = process.env.SECTION_S3_BUCKET?.trim() || DEFAULT_BUCKET;
  const region = process.env.SECTION_S3_REGION?.trim() || DEFAULT_REGION;
  const endpoint = normalizeEndpoint(process.env.SECTION_S3_ENDPOINT?.trim() || DEFAULT_ENDPOINT, bucket);
  return { accessKey, secretKey, bucket, region, endpoint };
}

export function assertCacheConfig(): void {
  s3Settings();
}

export function isRemoteCache(): boolean {
  return s3Settings() !== null;
}

export function describeCache(): string {
  const settings = s3Settings();
  if (!settings) return localCacheRoot();
  return `s3://${settings.bucket} (${settings.endpoint}, region ${settings.region})`;
}

/** Путь, который можно показать в ответе инструмента: папка на диске или s3://бакет/ключ. */
export function cacheUri(key = ""): string {
  const settings = s3Settings();
  if (!settings) return key ? diskPath(key) : localCacheRoot();
  return key ? `s3://${settings.bucket}/${key}` : `s3://${settings.bucket}`;
}

export function localCacheRoot(): string {
  const override = process.env.SECTION_CACHE_DIR?.trim();
  return override ? path.resolve(override) : path.join(PROJECT_ROOT, ".cache");
}

/** Каталог на диске: сам кэш либо временная копия объектов бакета для sharp и Playwright. */
function diskRoot(): string {
  const settings = s3Settings();
  if (!settings) return localCacheRoot();
  return path.join(os.tmpdir(), "section-decompose", settings.bucket);
}

export function joinKey(...parts: string[]): string {
  const segments = parts
    .flatMap((part) => part.split(/[/\\]+/))
    .filter((segment) => segment && segment !== ".");
  if (segments.some((segment) => segment === "..")) throw new Error("invalid cache key");
  return segments.join("/");
}

export function diskPath(key: string): string {
  const segments = key ? joinKey(key).split("/") : [];
  return segments.length === 0 ? diskRoot() : path.join(diskRoot(), ...segments);
}

/**
 * `https://decomposer-mcp.fra1.digitaloceanspaces.com` — адрес бакета.
 * Клиенту нужен региональный endpoint без имени бакета.
 */
function normalizeEndpoint(endpoint: string, bucket: string): string {
  const url = new URL(endpoint);
  const prefix = `${bucket}.`;
  if (url.hostname.startsWith(prefix)) url.hostname = url.hostname.slice(prefix.length);
  return url.origin;
}

let client: S3Client | null = null;

function s3(): S3Client {
  const settings = s3Settings();
  if (!settings) throw new Error("S3 cache is not configured");
  if (!client) {
    client = new S3Client({
      region: settings.region,
      endpoint: settings.endpoint,
      forcePathStyle: false,
      credentials: { accessKeyId: settings.accessKey, secretAccessKey: settings.secretKey },
      // Spaces отклоняет aws-chunked checksum, который SDK шлёт по умолчанию.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  }
  return client;
}

function isMissing(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const named = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return named.name === "NoSuchKey" || named.name === "NotFound" || named.$metadata?.httpStatusCode === 404;
}

function isEnoent(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { code?: string }).code === "ENOENT";
}

function contentType(key: string): string {
  const ext = path.extname(key).toLowerCase();
  if (ext === ".json") return "application/json";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".txt") return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

/** Момент нашей заливки: не скачивать объект заново в том же процессе. */
const publishedAt = new Map<string, number>();

async function putObject(key: string, body: Buffer): Promise<void> {
  const settings = s3Settings();
  if (!settings) return;
  await s3().send(
    new PutObjectCommand({
      Bucket: settings.bucket,
      Key: key,
      Body: body,
      ContentType: contentType(key),
    }),
  );
  publishedAt.set(key, Date.now());
}

export async function readCacheBytes(key: string): Promise<Buffer | null> {
  const objectKey = joinKey(key);
  if (!isRemoteCache()) {
    try {
      return await readFile(diskPath(objectKey));
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
  }
  try {
    const res = await s3().send(new GetObjectCommand({ Bucket: s3Settings()!.bucket, Key: objectKey }));
    if (!res.Body) return null;
    return Buffer.from(await res.Body.transformToByteArray());
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function readCacheText(key: string): Promise<string | null> {
  const bytes = await readCacheBytes(key);
  return bytes ? bytes.toString("utf8") : null;
}

async function writeDisk(key: string, body: Buffer): Promise<string> {
  const dest = diskPath(key);
  await mkdir(path.dirname(dest), { recursive: true });
  await writeFile(dest, body);
  return dest;
}

export async function writeLocalText(key: string, text: string): Promise<void> {
  await writeDisk(joinKey(key), Buffer.from(text, "utf8"));
}

/** Пишет объект в кэш. На диске — в папку кэша, в бакете — туда же во временную копию и в объект. */
export async function writeCacheText(key: string, text: string): Promise<void> {
  const objectKey = joinKey(key);
  const body = Buffer.from(text, "utf8");
  await writeDisk(objectKey, body);
  await putObject(objectKey, body);
}

export async function publishFile(key: string): Promise<void> {
  if (!isRemoteCache()) return;
  const objectKey = joinKey(key);
  await putObject(objectKey, await readFile(diskPath(objectKey)));
}

/** Заливает все файлы префикса. JSON — последним, чтобы оборванная загрузка не выглядела как готовый снимок. */
export async function publishTree(prefix: string): Promise<void> {
  if (!isRemoteCache()) return;
  const rootKey = joinKey(prefix);
  const files: string[] = [];
  const walk = async (dir: string, keyPrefix: string) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) return;
      throw error;
    }
    for (const entry of entries) {
      const key = joinKey(keyPrefix, entry.name);
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), key);
      else if (entry.isFile()) files.push(key);
    }
  };
  await walk(diskPath(rootKey), rootKey);
  files.sort((a, b) => Number(a.endsWith(".json")) - Number(b.endsWith(".json")));
  for (const key of files) await publishFile(key);
}

type Head = { size: number; modifiedMs: number };

async function headObject(key: string): Promise<Head | null> {
  const settings = s3Settings();
  if (!settings) return null;
  try {
    const res = await s3().send(new HeadObjectCommand({ Bucket: settings.bucket, Key: key }));
    return { size: res.ContentLength ?? -1, modifiedMs: res.LastModified?.getTime() ?? 0 };
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Локальный файл для sharp. Из бакета скачивает, если временной копии нет или она старше объекта. */
export async function materialize(key: string): Promise<string> {
  const objectKey = joinKey(key);
  const dest = diskPath(objectKey);
  if (!isRemoteCache()) {
    try {
      await stat(dest);
      return dest;
    } catch (error) {
      if (isEnoent(error)) throw new Error(`cache object not found: ${objectKey}`);
      throw error;
    }
  }
  const head = await headObject(objectKey);
  if (!head) throw new Error(`cache object not found: ${objectKey}`);
  let local: { size: number; mtimeMs: number } | null = null;
  try {
    const info = await stat(dest);
    local = { size: info.size, mtimeMs: info.mtimeMs };
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }
  const stamped = publishedAt.get(objectKey);
  const sameSize = !!local && local.size === head.size;
  const fresh =
    sameSize &&
    !!local &&
    (stamped !== undefined ? stamped + 5000 >= head.modifiedMs : local.mtimeMs + 5000 >= head.modifiedMs);
  if (fresh) return dest;
  const bytes = await readCacheBytes(objectKey);
  if (!bytes) throw new Error(`cache object not found: ${objectKey}`);
  await writeDisk(objectKey, bytes);
  if (head.modifiedMs > 0) {
    const when = new Date(head.modifiedMs);
    await utimes(dest, when, when);
  }
  return dest;
}

/** Имена дочерних «папок»: сайты в корне кэша или страницы внутри сайта. */
export async function listChildNames(prefix: string): Promise<string[]> {
  const objectPrefix = prefix ? joinKey(prefix) : "";
  if (!isRemoteCache()) {
    try {
      const entries = await readdir(diskPath(objectPrefix), { withFileTypes: true });
      return entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }
  }
  const settings = s3Settings()!;
  const names: string[] = [];
  let token: string | undefined;
  const listPrefix = objectPrefix ? `${objectPrefix}/` : "";
  do {
    const res = await s3().send(
      new ListObjectsV2Command({
        Bucket: settings.bucket,
        ...(listPrefix ? { Prefix: listPrefix } : {}),
        Delimiter: "/",
        ContinuationToken: token,
      }),
    );
    for (const common of res.CommonPrefixes ?? []) {
      const value = common.Prefix ?? "";
      const name = value.slice(listPrefix.length).replace(/\/$/, "");
      if (name && !name.includes("/")) names.push(name);
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  names.sort();
  return names;
}

/** Сбрасывает временную копию страницы перед новой съёмкой. Объекты в бакете не трогает. */
export async function removeStage(key: string): Promise<void> {
  if (!isRemoteCache()) return;
  const prefix = joinKey(key);
  for (const stamped of publishedAt.keys()) {
    if (stamped === prefix || stamped.startsWith(`${prefix}/`)) publishedAt.delete(stamped);
  }
  await rm(diskPath(prefix), { recursive: true, force: true });
}
