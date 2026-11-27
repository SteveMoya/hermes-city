// Genera un token de instalación de connector SIN pasar por la UI (arranque de un servidor).
// Uso (Node ≥ 22.18, con type stripping):
//   node worker/scripts/mint-connector-token.ts <buildingId> [--local|--remote] [--url <origen>]
//        [--persist-to <dir>] [--json]
// Por defecto --local (D1 de `wrangler dev`). Inserta SOLO el SHA-256 del token con
// `wrangler d1 execute … --config worker/wrangler.toml` y muestra el token una única vez.
// --persist-to (solo local) apunta a una D1 local aislada (la usa tests/live/connector-e2e.mjs).
// El token caduca a los 10 min y sirve para un único registro.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

const TTL_MS = 10 * 60_000;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const USAGE = "Uso: node worker/scripts/mint-connector-token.ts <buildingId> [--local|--remote] [--url <origen>] [--persist-to <dir>] [--json]";
const VALUE_FLAGS = new Set(["--url", "--persist-to"]);
const args = process.argv.slice(2);
const positional: string[] = [];
const values = new Map<string, string>();
const flags = new Set<string>();
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i] ?? "";
  if (VALUE_FLAGS.has(arg)) {
    const value = args[i + 1];
    if (value === undefined) fail(USAGE);
    values.set(arg, value);
    i += 1;
  } else if (arg.startsWith("--")) {
    if (!["--local", "--remote", "--json"].includes(arg)) fail(`Opción desconocida: ${arg}\n${USAGE}`);
    flags.add(arg);
  } else {
    positional.push(arg);
  }
}
const buildingId = positional[0];
const remote = flags.has("--remote");
const asJson = flags.has("--json");
const persistTo = values.get("--persist-to");
const origin = (values.get("--url") ?? (remote ? undefined : "http://localhost:8787"))?.replace(/\/+$/, "");

if (positional.length !== 1 || !buildingId || !ID_PATTERN.test(buildingId)) fail(USAGE);
if (remote && flags.has("--local")) fail("Elige --local o --remote, no ambos");
if (remote && persistTo !== undefined) fail("--persist-to solo tiene sentido con --local");
if (!origin || !/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._~/-]*)?$/.test(origin)) {
  fail("Con --remote indica el origen público del Worker: --url https://…");
}

const token = randomBytes(32).toString("base64url");
const tokenHash = createHash("sha256").update(token).digest("hex");
const now = Date.now();
const createdAt = new Date(now).toISOString();
const expiresAt = new Date(now + TTL_MS).toISOString();

// wrangler d1 execute --command no admite parámetros: todos los valores están validados
// (id con patrón estricto, hash hexadecimal, fechas ISO), así que no hay comillas que escapar.
const sql =
  "INSERT INTO connector_tokens (token_hash, building_id, expires_at, used_at, created_at, created_by) " +
  `SELECT '${tokenHash}', '${buildingId}', '${expiresAt}', NULL, '${createdAt}', 'cli' ` +
  `WHERE EXISTS (SELECT 1 FROM buildings WHERE id = '${buildingId}') RETURNING building_id`;

const root = join(import.meta.dirname, "..", "..");
const localBin = join(root, "node_modules", ".bin", "wrangler");
const wrangler = existsSync(localBin) ? localBin : "wrangler";
let output: string;
try {
  const target = remote ? ["--remote"] : persistTo === undefined ? ["--local"] : ["--local", "--persist-to", persistTo];
  output = execFileSync(
    wrangler,
    ["d1", "execute", "agents-city", ...target, "--config", join(root, "worker", "wrangler.toml"), "--command", sql, "--json"],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" } },
  );
} catch (error) {
  const stderr = error instanceof Error && "stderr" in error ? String((error as { stderr: unknown }).stderr) : String(error);
  fail(`wrangler d1 execute falló (¿migraciones aplicadas?):\n${stderr.slice(0, 2000)}`);
}

// La salida --json es [{ results: [...] }]. En local meta no trae `changes`, así que la
// inserción se confirma con RETURNING: una fila si el servidor existe, ninguna si no.
let inserted = 0;
try {
  const parsed: unknown = JSON.parse(output);
  const first: unknown = Array.isArray(parsed) ? parsed[0] : null;
  const results = first && typeof first === "object" && "results" in first ? (first as { results: unknown }).results : null;
  if (Array.isArray(results)) inserted = results.length;
} catch {
  fail("Respuesta de wrangler ilegible");
}
if (inserted !== 1) fail(`No existe el servidor ${buildingId} en la base ${remote ? "remota" : "local"}`);

const installCommand = `agents-city-connector register --url '${origin}' --token '${token}' && agents-city-connector run`;
if (asJson) {
  process.stdout.write(`${JSON.stringify({ buildingId, token, expiresAt, installCommand })}\n`);
} else {
  process.stdout.write(
    [
      `Token de un solo uso para ${buildingId} (caduca ${expiresAt}):`,
      "",
      `  ${token}`,
      "",
      "Comando de instalación (cópialo una vez; no se vuelve a mostrar):",
      "",
      `  ${installCommand}`,
      "",
    ].join("\n"),
  );
}
