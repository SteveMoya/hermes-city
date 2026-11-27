// Comprobación de higiene para un repositorio PÚBLICO. Falla si en los ficheros versionados (y, con
// --dist, en el compilado) aparece algo que identifica a una persona o a una cuenta:
//   - direcciones IPv4 públicas, correos que no sean de ejemplo o noreply,
//   - rutas locales de usuario (/home/<usuario>, /Users/<usuario>, C:\Users\<usuario>),
//   - subdominios de cuenta de Workers (<nombre>.<subdominio>.workers.dev) con un subdominio real,
//   - identificadores de base D1 reales en worker/wrangler.toml.
// Los patrones son genéricos a propósito: este fichero no puede contener los valores que protege.
//
//   node scripts/check-public-safety.mjs [--dist]
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const includeDist = process.argv.includes("--dist");

const EXAMPLE_IPV4 = /^(?:127\.|0\.|10\.|192\.168\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const ALLOWED_EMAIL_DOMAIN = /(?:@|\.)(?:example\.(?:com|org|net)|users\.noreply\.github\.com|localhost)$/i;
const ALLOWED_PATH_USERS = new Set(["user", "usuario", "runner", "me", "you", "name", "tu-usuario", "your-user", "nobody"]);
const ALLOWED_WORKERS_SUBDOMAIN = /^(?:example|tu-subdominio|your-subdomain|<[^>]+>|subdomain)$/i;
const PLACEHOLDER_D1 = "00000000-0000-0000-0000-000000000000";

/** Ficheros que contienen datos binarios o de terceros: no se revisan. */
const SKIP = /(?:^|\/)(?:pnpm-lock\.yaml|go\.sum)$|\.(?:png|jpg|jpeg|gif|webp|ico|woff2?|ttf|wasm|map)$/i;

const rules = [
  {
    name: "IPv4 pública",
    pattern: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
    bad: (m, line) => !EXAMPLE_IPV4.test(m) && !/\bv?\d+\.\d+\.\d+\.\d+[-+]/.test(line) && !/version|semver|"\^?~?\d+\.\d+\.\d+\.\d+"/i.test(line),
  },
  {
    name: "correo personal",
    pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g,
    bad: (m) => !ALLOWED_EMAIL_DOMAIN.test(m) && !/^[^@]+@\d+(?:\.\d+)*$/.test(m) && !/\.(?:js|ts|mjs|css|png|svg|json)$/i.test(m),
  },
  {
    name: "ruta local de usuario",
    pattern: /(?:\/home\/|\/Users\/|[A-Za-z]:\\Users\\)([A-Za-z0-9._-]+)/g,
    bad: (_m, _line, group) => group !== undefined && !ALLOWED_PATH_USERS.has(group.toLowerCase()),
  },
  {
    name: "subdominio de cuenta de Workers",
    pattern: /\b[a-z0-9-]+\.([a-z0-9-]+)\.workers\.dev\b/gi,
    bad: (_m, _line, group) => group !== undefined && !ALLOWED_WORKERS_SUBDOMAIN.test(group),
  },
];

function trackedFiles() {
  return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
}

function distFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...distFiles(full));
    else out.push(relative(root, full));
  }
  return out;
}

const files = [...trackedFiles(), ...(includeDist ? distFiles(join(root, "dist")) : [])].filter((f) => !SKIP.test(f));
const findings = [];

for (const file of files) {
  let text;
  try {
    text = readFileSync(join(root, file), "utf8");
  } catch {
    continue;
  }
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    for (const rule of rules) {
      for (const match of line.matchAll(rule.pattern)) {
        if (rule.bad(match[0], line, match[1])) findings.push({ file, line: index + 1, rule: rule.name, value: match[0] });
      }
    }
  });
}

// El marcador de worker/wrangler.toml debe seguir siendo el marcador.
if (existsSync(join(root, "worker/wrangler.toml"))) {
  const toml = readFileSync(join(root, "worker/wrangler.toml"), "utf8");
  for (const match of toml.matchAll(/database_id\s*=\s*"([^"]*)"/g)) {
    if (match[1] !== PLACEHOLDER_D1) findings.push({ file: "worker/wrangler.toml", line: 0, rule: "database_id real", value: match[1] ?? "" });
  }
}

if (findings.length > 0) {
  process.stderr.write(`check-public-safety: ${findings.length} hallazgo(s)\n`);
  for (const f of findings.slice(0, 50)) process.stderr.write(`  ${f.file}:${f.line}  [${f.rule}]  ${f.value}\n`);
  process.exit(1);
}
process.stdout.write(`check-public-safety: sin hallazgos (${files.length} ficheros${includeDist ? ", con dist/" : ""})\n`);
