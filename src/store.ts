import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { ENV_FILE, PROJECT_ROOT, envSource, envValue } from "./env";

export type StorageMode = "local" | "s3";

export type S3Settings = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  /** `true` для MinIO, Cloudflare R2 и других хранилищ без адресов вида `<bucket>.<host>`. */
  forcePathStyle: boolean;
  /** Папка внутри бакета, если бакет общий с другими данными. */
  prefix: string;
};

export type StorageState =
  | { status: "ready"; mode: "local"; root: string }
  | { status: "ready"; mode: "s3"; settings: S3Settings }
  | { status: "unset" }
  | { status: "invalid"; mode: string; problems: string[]; missing: string[] };

/** Переменные S3, которые должен заполнить пользователь. */
export const S3_REQUIRED = [
  "SECTION_S3_ENDPOINT",
  "SECTION_S3_REGION",
  "SECTION_S3_BUCKET",
  "SECTION_S3_ACCESS_KEY",
  "SECTION_S3_SECRET_KEY",
] as const;

export const S3_OPTIONAL = ["SECTION_S3_FORCE_PATH_STYLE", "SECTION_S3_PREFIX"] as const;

export type ProviderHint = {
  label: string;
  endpoint: string;
  region: string;
  forcePathStyle: boolean;
  note: string;
};

/** Подсказки для пользователя: адрес и регион у каждого S3-совместимого провайдера свои. */
export const PROVIDERS: Record<string, ProviderHint> = {
  aws: {
    label: "AWS S3",
    endpoint: "https://s3.<region>.amazonaws.com",
    region: "eu-central-1",
    forcePathStyle: false,
    note: "IAM user with s3:GetObject, s3:PutObject and s3:ListBucket on the bucket.",
  },
  digitalocean: {
    label: "DigitalOcean Spaces",
    endpoint: "https://<region>.digitaloceanspaces.com",
    region: "fra1",
    forcePathStyle: false,
    note: "Spaces access key from API → Spaces Keys. Use the regional endpoint, not the bucket URL.",
  },
  r2: {
    label: "Cloudflare R2",
    endpoint: "https://<account_id>.r2.cloudflarestorage.com",
    region: "auto",
    forcePathStyle: true,
    note: "R2 API token with Object Read & Write on the bucket.",
  },
  minio: {
    label: "MinIO (self-hosted)",
    endpoint: "http://localhost:9000",
    region: "us-east-1",
    forcePathStyle: true,
    note: "Access key of a MinIO user with readwrite access to the bucket.",
  },
  backblaze: {
    label: "Backblaze B2",
    endpoint: "https://s3.<region>.backblazeb2.com",
    region: "eu-central-003",
    forcePathStyle: false,
    note: "Application key with read and write access to the bucket; keyID is the access key.",
  },
  other: {
    label: "Other S3-compatible storage",
    endpoint: "https://<s3 endpoint of your provider>",
    region: "<region of the bucket>",
    forcePathStyle: false,
    note: "Any storage with the S3 API works. Set SECTION_S3_FORCE_PATH_STYLE=true if the provider needs path-style URLs.",
  },
};

function truthy(value: string): boolean {
  return /^(1|true|yes|on)$/i.test(value);
}

/** Текущие настройки хранилища. `.env` перечитывается перед каждым вызовом инструмента. */
export function storageState(): StorageState {
  const mode = envValue("SECTION_STORAGE").toLowerCase();
  if (!mode) return { status: "unset" };
  if (mode === "local") return { status: "ready", mode: "local", root: localCacheRoot() };
  if (mode !== "s3") {
    return {
      status: "invalid",
      mode,
      problems: [`SECTION_STORAGE="${mode}" is not supported; use local or s3`],
      missing: [],
    };
  }

  const missing = S3_REQUIRED.filter((name) => !envValue(name));
  const problems = missing.map((name) => `${name} is empty`);
  const endpointRaw = envValue("SECTION_S3_ENDPOINT");
  let endpoint = "";
  if (endpointRaw) {
    try {
      endpoint = normalizeEndpoint(endpointRaw, envValue("SECTION_S3_BUCKET"));
    } catch {
      problems.push(`SECTION_S3_ENDPOINT="${endpointRaw}" is not a URL; it must start with https:// or http://`);
    }
  }
  if (problems.length > 0) return { status: "invalid", mode, problems, missing: [...missing] };

  return {
    status: "ready",
    mode: "s3",
    settings: {
      endpoint,
      region: envValue("SECTION_S3_REGION"),
      bucket: envValue("SECTION_S3_BUCKET"),
      accessKey: envValue("SECTION_S3_ACCESS_KEY"),
      secretKey: envValue("SECTION_S3_SECRET_KEY"),
      forcePathStyle: truthy(envValue("SECTION_S3_FORCE_PATH_STYLE")),
      prefix: envValue("SECTION_S3_PREFIX").replace(/^\/+|\/+$/g, ""),
    },
  };
}

/** Где задан режим: в env MCP-клиента или в `.env`. Нужен, чтобы подсказать, какой файл править. */
export function storageSettingSource(name = "SECTION_STORAGE"): string {
  const source = envSource(name);
  if (source === "client") return "the env block of the MCP client config (mcp.json), which overrides .env";
  if (source === "file") return ENV_FILE;
  return "nowhere";
}

export class StorageNotReadyError extends Error {}

function ready(): Extract<StorageState, { status: "ready" }> {
  const state = storageState();
  if (state.status === "ready") return state;
  if (state.status === "unset") {
    throw new StorageNotReadyError(
      `storage is not configured: set SECTION_STORAGE=local or SECTION_STORAGE=s3 in ${ENV_FILE}, or call set_storage`,
    );
  }
  throw new StorageNotReadyError(`storage is misconfigured (${state.problems.join("; ")}); fix ${ENV_FILE}`);
}

function s3Settings(): S3Settings | null {
  const state = ready();
  return state.mode === "s3" ? state.settings : null;
}

export function isRemoteCache(): boolean {
  return s3Settings() !== null;
}

export function describeCache(): string {
  const state = storageState();
  if (state.status === "unset") return "not configured (SECTION_STORAGE is empty)";
  if (state.status === "invalid") return `misconfigured: ${state.problems.join("; ")}`;
  if (state.mode === "local") return state.root;
  const { bucket, endpoint, region, prefix } = state.settings;
  return `s3://${bucket}${prefix ? `/${prefix}` : ""} (${endpoint}, region ${region})`;
}

/** Путь, который можно показать в ответе инструмента: папка на диске или s3://бакет/ключ. */
export function cacheUri(key = ""): string {
  const settings = s3Settings();
  if (!settings) return key ? diskPath(key) : localCacheRoot();
  const full = remoteKey(settings, key);
  return full ? `s3://${settings.bucket}/${full}` : `s3://${settings.bucket}`;
}

/** Папка локального кэша: SECTION_CACHE_DIR (относительный путь — от корня проекта) или `.cache/`. */
export function localCacheRoot(): string {
  const override = envValue("SECTION_CACHE_DIR");
  return override ? path.resolve(PROJECT_ROOT, override) : path.join(PROJECT_ROOT, ".cache");
}

/** Каталог на диске: сам кэш либо временная копия объектов бакета для sharp и Playwright. */
function diskRoot(): string {
  const settings = s3Settings();
  if (!settings) return localCacheRoot();
  const parts = [os.tmpdir(), "section-decompose", settings.bucket];
  if (settings.prefix) parts.push(...settings.prefix.split("/"));
  return path.join(...parts);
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

/** Ключ объекта в бакете: ключ кэша с префиксом SECTION_S3_PREFIX. */
function remoteKey(settings: S3Settings, key: string): string {
  return settings.prefix ? joinKey(settings.prefix, key) : key;
}

/**
 * `https://<bucket>.fra1.example.com` — адрес бакета, а не провайдера.
 * Клиенту нужен endpoint без имени бакета, поэтому префикс `<bucket>.` срезаем.
 */
function normalizeEndpoint(endpoint: string, bucket: string): string {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("unsupported protocol");
  const prefix = `${bucket}.`;
  if (bucket && url.hostname.startsWith(prefix)) url.hostname = url.hostname.slice(prefix.length);
  return url.origin;
}

let client: { signature: string; s3: S3Client } | null = null;

/** Клиент пересоздаётся, если пользователь поменял настройки в `.env` на лету. */
function s3(settings: S3Settings): S3Client {
  const signature = JSON.stringify([
    settings.endpoint,
    settings.region,
    settings.accessKey,
    settings.secretKey,
    settings.forcePathStyle,
  ]);
  if (!client || client.signature !== signature) {
    client?.s3.destroy();
    client = {
      signature,
      s3: new S3Client({
        region: settings.region,
        endpoint: settings.endpoint,
        forcePathStyle: settings.forcePathStyle,
        credentials: { accessKeyId: settings.accessKey, secretAccessKey: settings.secretKey },
        // Часть S3-совместимых хранилищ отклоняет aws-chunked checksum, который SDK шлёт по умолчанию.
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
      }),
    };
  }
  return client.s3;
}

type S3Error = { name?: string; code?: string; message?: string; $metadata?: { httpStatusCode?: number } };

function isMissing(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const named = error as S3Error;
  if (named.name === "NoSuchBucket") return false;
  return named.name === "NoSuchKey" || named.name === "NotFound" || named.$metadata?.httpStatusCode === 404;
}

function isEnoent(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { code?: string }).code === "ENOENT";
}

/** Ошибка хранилища с подсказкой, какие переменные проверить. Ключи в текст не попадают. */
export function explainS3Error(error: unknown, settings: S3Settings): Error {
  const named = (error && typeof error === "object" ? error : {}) as S3Error;
  const status = named.$metadata?.httpStatusCode;
  const name = named.name ?? named.code ?? "";
  const where = `Check them in ${storageSettingSource("SECTION_S3_ACCESS_KEY")}.`;
  let hint: string;
  if (["InvalidAccessKeyId", "SignatureDoesNotMatch", "InvalidToken", "AuthorizationHeaderMalformed"].includes(name)) {
    hint = `the storage rejected the keys (${name}): SECTION_S3_ACCESS_KEY / SECTION_S3_SECRET_KEY are wrong, or SECTION_S3_REGION does not match the bucket. ${where}`;
  } else if (name === "NoSuchBucket") {
    hint = `bucket "${settings.bucket}" does not exist at ${settings.endpoint}: check SECTION_S3_BUCKET and SECTION_S3_ENDPOINT. ${where}`;
  } else if (status === 403 || name === "AccessDenied") {
    hint = `access denied to bucket "${settings.bucket}": the key needs read, write and list permissions on it. ${where}`;
  } else if (status === 301 || name === "PermanentRedirect") {
    hint = `the bucket lives in another region or endpoint: check SECTION_S3_REGION and SECTION_S3_ENDPOINT. ${where}`;
  } else if (["ENOTFOUND", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN"].includes(named.code ?? name)) {
    hint = `cannot reach ${settings.endpoint} (${named.code ?? name}): check SECTION_S3_ENDPOINT and the network. ${where}`;
  } else {
    return error instanceof Error ? error : new Error(String(error));
  }
  return new Error(`storage error: ${hint}`);
}

async function send<T>(settings: S3Settings, run: (client: S3Client) => Promise<T>): Promise<T> {
  try {
    return await run(s3(settings));
  } catch (error) {
    if (isMissing(error)) throw error;
    throw explainS3Error(error, settings);
  }
}

/** Проверка доступа: список одного объекта. Нужна для get_storage. */
export async function checkStorageAccess(): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const settings = s3Settings();
    if (!settings) {
      await mkdir(localCacheRoot(), { recursive: true });
      return { ok: true };
    }
    await send(settings, (c) =>
      c.send(
        new ListObjectsV2Command({
          Bucket: settings.bucket,
          MaxKeys: 1,
          ...(settings.prefix ? { Prefix: `${settings.prefix}/` } : {}),
        }),
      ),
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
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
  await send(settings, (c) =>
    c.send(
      new PutObjectCommand({
        Bucket: settings.bucket,
        Key: remoteKey(settings, key),
        Body: body,
        ContentType: contentType(key),
      }),
    ),
  );
  publishedAt.set(key, Date.now());
}

export async function readCacheBytes(key: string): Promise<Buffer | null> {
  const objectKey = joinKey(key);
  const settings = s3Settings();
  if (!settings) {
    try {
      return await readFile(diskPath(objectKey));
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
  }
  try {
    const res = await send(settings, (c) =>
      c.send(new GetObjectCommand({ Bucket: settings.bucket, Key: remoteKey(settings, objectKey) })),
    );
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

async function headObject(settings: S3Settings, key: string): Promise<Head | null> {
  try {
    const res = await send(settings, (c) =>
      c.send(new HeadObjectCommand({ Bucket: settings.bucket, Key: remoteKey(settings, key) })),
    );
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
  const settings = s3Settings();
  if (!settings) {
    try {
      await stat(dest);
      return dest;
    } catch (error) {
      if (isEnoent(error)) throw new Error(`cache object not found: ${objectKey}`);
      throw error;
    }
  }
  const head = await headObject(settings, objectKey);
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
  const settings = s3Settings();
  if (!settings) {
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
  const names: string[] = [];
  let token: string | undefined;
  const fullPrefix = remoteKey(settings, objectPrefix);
  const listPrefix = fullPrefix ? `${fullPrefix}/` : "";
  do {
    const res = await send(settings, (c) =>
      c.send(
        new ListObjectsV2Command({
          Bucket: settings.bucket,
          ...(listPrefix ? { Prefix: listPrefix } : {}),
          Delimiter: "/",
          ContinuationToken: token,
        }),
      ),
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
