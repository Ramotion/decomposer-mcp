import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** `.env` в корне проекта; другой файл можно указать через SECTION_ENV_FILE в env клиента. */
export const ENV_FILE = process.env.SECTION_ENV_FILE?.trim()
  ? path.resolve(process.env.SECTION_ENV_FILE.trim())
  : path.join(PROJECT_ROOT, ".env");

/** Непустые переменные, которые задал MCP-клиент (`env` в mcp.json) или shell. Они важнее `.env`. */
const fromProcess = new Set(Object.keys(process.env).filter((key) => process.env[key]?.trim()));
/** Переменные, которые мы взяли из `.env` при последнем чтении. */
const fromFile = new Set<string>();

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

function unquote(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\n/g, "\n").replace(/\\"/g, '"');
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  const comment = value.search(/\s#/);
  return (comment >= 0 ? value.slice(0, comment) : value).trim();
}

function parse(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const match = LINE.exec(line);
    if (match) values.set(match[1], unquote(match[2]));
  }
  return values;
}

function readEnvText(): string {
  try {
    return readFileSync(ENV_FILE, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return "";
    throw error;
  }
}

/**
 * Читает `.env` в process.env, не перекрывая переменные клиента.
 * Вызывается на каждый вызов инструмента: правки файла применяются без перезапуска сервера.
 */
export function loadEnvFile(): void {
  const values = parse(readEnvText());
  for (const key of fromFile) {
    if (!values.has(key)) delete process.env[key];
  }
  fromFile.clear();
  for (const [key, value] of values) {
    if (fromProcess.has(key)) continue;
    process.env[key] = value;
    fromFile.add(key);
  }
}

/** Откуда пришло значение: из конфигурации MCP-клиента, из `.env` или ниоткуда. */
export function envSource(name: string): "client" | "file" | null {
  if (fromProcess.has(name) && process.env[name]?.trim()) return "client";
  if (fromFile.has(name) && process.env[name]?.trim()) return "file";
  return null;
}

export function envValue(name: string): string {
  return process.env[name]?.trim() ?? "";
}

/**
 * Записывает значения в `.env`: меняет существующие строки, остальные дописывает в конец.
 * keepFilled — не трогать переменные, у которых в файле уже есть непустое значение.
 */
export function writeEnvFile(values: Record<string, string>, keepFilled = false): void {
  const lines = readEnvText().split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  for (const [key, value] of Object.entries(values)) {
    const index = lines.findIndex((line) => LINE.exec(line)?.[1] === key);
    if (index >= 0) {
      if (keepFilled && unquote(LINE.exec(lines[index])![2])) continue;
      lines[index] = `${key}=${value}`;
    } else {
      lines.push(`${key}=${value}`);
    }
  }
  writeFileSync(ENV_FILE, `${lines.join("\n")}\n`, { mode: 0o600 });
  loadEnvFile();
}

loadEnvFile();
