// Despliegue en Cloudflare con tus propios identificadores (el repositorio no contiene ninguno).
//
//   D1_DATABASE_ID=<id> node scripts/deploy.mjs [deploy|migrate]
//
// - `deploy` (por defecto): compila la web contra la API y despliega el Worker.
// - `migrate`: aplica las migraciones D1 en REMOTO (haz antes una copia: docs/DEPLOY.md).
// El id de la base se toma de D1_DATABASE_ID o del fichero .env.deploy (ignorado por git). Se genera
// worker/wrangler.deploy.toml (también ignorado) sustituyendo el marcador de worker/wrangler.toml.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLACEHOLDER = "00000000-0000-0000-0000-000000000000";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(message) {
  process.stderr.write(`deploy: ${message}\n`);
  process.exit(1);
}

function readEnvFile() {
  const file = join(root, ".env.deploy");
  if (!existsSync(file)) return {};
  const values = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match?.[1] && match[2] !== undefined) values[match[1]] = match[2].replace(/^["']|["']$/g, "");
  }
  return values;
}

function run(command, args, env = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", env: { ...process.env, ...env } });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const mode = process.argv[2] ?? "deploy";
if (mode !== "deploy" && mode !== "migrate") fail("modo desconocido: usa «deploy» o «migrate»");

const databaseId = process.env["D1_DATABASE_ID"] ?? readEnvFile()["D1_DATABASE_ID"] ?? "";
if (!UUID.test(databaseId) || databaseId === PLACEHOLDER) {
  fail("define D1_DATABASE_ID con el id de tu base (wrangler d1 create agents-city); ver docs/DEPLOY.md");
}

const template = readFileSync(join(root, "worker/wrangler.toml"), "utf8");
if (!template.includes(PLACEHOLDER)) fail("worker/wrangler.toml no contiene el marcador de database_id");
const generated = "worker/wrangler.deploy.toml";
writeFileSync(join(root, generated), template.replace(PLACEHOLDER, databaseId));

if (mode === "migrate") {
  run("pnpm", ["exec", "wrangler", "d1", "migrations", "apply", "agents-city", "--remote", "--config", generated]);
} else {
  run("pnpm", ["exec", "astro", "build"], { PUBLIC_WORLD_SOURCE: "api" });
  run("pnpm", ["exec", "wrangler", "deploy", "--config", generated]);
}
