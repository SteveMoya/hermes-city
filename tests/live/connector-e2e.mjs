#!/usr/bin/env node
// Prueba en vivo de la Fase 3 (S1): Worker local + connector Go REAL contra este equipo.
// 1. Arranca `wrangler dev` en :8787 (lo arranca y lo para esta prueba) con una D1 local
//    AISLADA (--persist-to en un directorio temporal) y aplica las migraciones.
// 2. Pide un token de un solo uso para 'hermes-local', compila el connector y lo registra.
// 3. Lo ejecuta con HERMES_HOME=~/.hermes (lectura) y --allow-pty, y comprueba en ≤ 30 s:
//    connector online con métricas reales (measuredAt), ≥ 1 agente con source 'hermes',
//    `uptime` en solo lectura, PTY rechazada con la terminal deshabilitada, PTY con
//    `echo agents-city-ok` tras habilitarla, auditoría descifrada (y cifrada en D1),
//    revocación → el connector sale con el mensaje de revocado, y el token no se reutiliza.
// Requisitos: Node ≥ 22, Go, y worker/.dev.vars con DEV_AUTH_BYPASS=true y AES_KEY.
// Uso: node tests/live/connector-e2e.mjs
// Imprime UNA línea JSON con el resultado y sale con código ≠ 0 si algo falla.

import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const ROOT = join(import.meta.dirname, "..", "..");
const PORT = 8787;
const BASE = `http://localhost:${PORT}`;
const BUILDING = "hermes-local";
const WITHIN_MS = 30_000;
const HERMES_HOME = process.env.HERMES_HOME ?? join(homedir(), ".hermes");
const WRANGLER = existsSync(join(ROOT, "node_modules", ".bin", "wrangler")) ? join(ROOT, "node_modules", ".bin", "wrangler") : "wrangler";
const CONFIG = join(ROOT, "worker", "wrangler.toml");

const started = Date.now();
const tmp = mkdtempSync(join(tmpdir(), "agents-city-e2e-"));
const persist = join(tmp, "state");
const binary = join(tmp, "agents-city-connector");
const connectorConfig = join(tmp, "connector.json");
const children = [];
const checks = {};
let wranglerLog = "";
let connectorLog = "";

// --- Utilidades ---

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function redact(text) {
  // Nunca se imprime un secreto: AES_KEY, tokens de instalación ni Bearer.
  return text
    .split("\n")
    .filter((line) => !/AES_KEY/i.test(line))
    .join("\n")
    .replace(/Bearer\s+\S+/g, "Bearer <redacted>")
    .replace(/--token\s+\S+/g, "--token <redacted>")
    .slice(-1500);
}

async function cleanup() {
  for (const child of children.reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    try {
      process.kill(-child.pid, "SIGTERM"); // grupo de procesos completo (wrangler → workerd)
    } catch {
      child.kill("SIGTERM");
    }
  }
  const deadline = Date.now() + 5000;
  while (children.some((c) => c.exitCode === null && c.signalCode === null) && Date.now() < deadline) await sleep(100);
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // ya terminó
      }
    }
  }
  rmSync(tmp, { recursive: true, force: true });
}

async function finish(result) {
  await cleanup();
  process.stdout.write(JSON.stringify({ ...result, checks, elapsedMs: Date.now() - started }) + "\n");
  process.exit(result.pass ? 0 : 1);
}

class Failure extends Error {}

function assert(condition, reason) {
  if (!condition) throw new Failure(reason);
}

async function waitFor(what, fn, timeoutMs = WITHIN_MS, everyMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(everyMs);
  }
  throw new Failure(`timeout esperando ${what}${last instanceof Error ? `: ${last.message}` : ""}`);
}

function portFree(port) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

function startProcess(cmd, args, opts, onOutput) {
  const child = spawn(cmd, args, { ...opts, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (d) => onOutput(String(d)));
  child.stderr.on("data", (d) => onOutput(String(d)));
  children.push(child);
  return child;
}

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // no es JSON
  }
  return { status: res.status, json, text };
}

async function world() {
  const res = await api("GET", "/api/world");
  assert(res.status === 200, `/api/world → ${res.status}`);
  return res.json.buildings.find((b) => b.id === BUILDING);
}

const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
const unb64 = (text) => Buffer.from(text, "base64").toString("utf8");

/** Sesión de terminal: abre /ws/terminal y acumula mensajes. */
async function openTerminal() {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws/terminal?buildingId=${BUILDING}`);
  const messages = [];
  let closed = null;
  ws.addEventListener("message", (event) => messages.push(JSON.parse(String(event.data))));
  ws.addEventListener("close", (event) => {
    closed = { code: event.code, reason: event.reason };
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Failure("no se pudo abrir /ws/terminal")), { once: true });
  });
  return {
    ws,
    messages,
    closed: () => closed,
    send: (msg) => ws.send(JSON.stringify(msg)),
    next: (pred, what, ms = 15_000) => waitFor(what, () => messages.find(pred), ms, 50),
    output: () =>
      messages
        .filter((m) => m.type === "term.output")
        .map((m) => unb64(m.b64))
        .join(""),
  };
}

// --- Prueba ---

async function main() {
  // 0. Requisitos: puerto libre (nunca se mata un servidor ajeno) y .dev.vars con lo necesario.
  assert(await portFree(PORT), `el puerto ${PORT} está ocupado por otro proceso: ciérralo tú (esta prueba no mata servidores ajenos)`);
  const devVarsPath = join(ROOT, "worker", ".dev.vars");
  assert(existsSync(devVarsPath), "falta worker/.dev.vars (copia worker/.dev.vars.example)");
  const devVars = readFileSync(devVarsPath, "utf8");
  assert(/^DEV_AUTH_BYPASS=true\s*$/m.test(devVars), "worker/.dev.vars debe tener DEV_AUTH_BYPASS=true");
  assert(/^AES_KEY=\S{40,}\s*$/m.test(devVars), "worker/.dev.vars debe tener AES_KEY (head -c 32 /dev/urandom | base64)");
  assert(existsSync(join(HERMES_HOME, "state.db")) || existsSync(join(HERMES_HOME, "gateway_state.json")), `no hay estado de Hermes en ${HERMES_HOME}`);

  // 1. Compilar el connector (en paralelo con las migraciones).
  const build = execFileP("go", ["build", "-trimpath", "-o", binary, "."], { cwd: join(ROOT, "connector"), env: { ...process.env, CGO_ENABLED: "0" } });
  const migrate = execFileP(WRANGLER, ["d1", "migrations", "apply", "agents-city", "--local", "--persist-to", persist, "--config", CONFIG], {
    cwd: ROOT,
    env: { ...process.env, CI: "1" },
  });
  await Promise.all([build, migrate]);
  checks.migrated = true;
  checks.built = true;

  // 2. wrangler dev en segundo plano.
  const wrangler = startProcess(
    WRANGLER,
    ["dev", "--config", CONFIG, "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", persist, "--show-interactive-dev-session=false"],
    { cwd: ROOT, env: { ...process.env, CI: "1", NO_COLOR: "1" } },
    (text) => {
      wranglerLog = (wranglerLog + text).slice(-20_000);
    },
  );
  await waitFor(
    "wrangler dev en :8787",
    async () => {
      assert(wrangler.exitCode === null, "wrangler dev terminó al arrancar");
      return (await fetch(BASE + "/api/health")).ok;
    },
    60_000,
    500,
  );

  // 3. Token de un solo uso con el script de arranque (D1 local aislada). La ruta de la UI
  //    (POST /api/connectors/token) también se comprueba, aunque ese token no se usa.
  const script = await execFileP(
    process.execPath,
    [join(ROOT, "worker", "scripts", "mint-connector-token.ts"), BUILDING, "--local", "--persist-to", persist, "--url", BASE, "--json"],
    { cwd: ROOT, env: { ...process.env, CI: "1" } },
  ).catch((e) => e);
  assert(script.code === undefined || script.code === 0, `mint-connector-token.ts falló: ${redact(String(script.stderr ?? script))}`);
  const minted = JSON.parse(script.stdout);
  assert(/^[A-Za-z0-9_-]{43}$/.test(minted.token) && minted.installCommand.includes(BASE), "salida del script de token inesperada");
  const token = minted.token;
  const viaApi = await api("POST", "/api/connectors/token", { buildingId: BUILDING });
  assert(viaApi.status === 201 && /^[A-Za-z0-9_-]{43}$/.test(viaApi.json?.token ?? "") && viaApi.json.installCommand.includes(BASE), `POST /api/connectors/token → ${viaApi.status}`);
  assert(viaApi.json.token !== token && Date.parse(viaApi.json.expiresAt) - Date.now() <= 10 * 60_000, "token de la API inesperado");
  checks.tokenMinted = { script: true, api: true };

  // 4. Registro con el binario real.
  const reg = await execFileP(binary, ["register", "--url", BASE, "--token", token, "--config", connectorConfig], { cwd: tmp }).catch((e) => e);
  assert(reg.code === undefined || reg.code === 0, `connector register falló: ${redact(String(reg.stderr ?? reg))}`);
  const saved = JSON.parse(readFileSync(connectorConfig, "utf8"));
  const connectorId = saved.connectorId;
  assert(typeof connectorId === "string" && connectorId.length > 0, "connector.json sin connectorId");
  checks.registered = true;

  // 5. Ejecutarlo contra el estado REAL de Hermes (solo lectura).
  const tRun = Date.now();
  let exitInfo = null;
  const connector = startProcess(
    binary,
    ["run", "--config", connectorConfig, "--hermes-home", HERMES_HOME, "--allow-pty"],
    { cwd: tmp, env: { ...process.env, HERMES_HOME } },
    (text) => {
      connectorLog = (connectorLog + text).slice(-20_000);
    },
  );
  const exited = new Promise((resolve) => connector.on("exit", (code, signal) => resolve((exitInfo = { code, signal }))));

  // 6. Online + métricas reales + agentes de Hermes en ≤ 30 s.
  const live = await waitFor("connector online con métricas y agentes de Hermes", async () => {
    const b = await world();
    const hermesAgents = b.floors.flatMap((f) => f.agents).filter((a) => a.source === "hermes");
    if (b.connector?.status !== "online" || !b.metrics?.measuredAt || hermesAgents.length === 0) return null;
    return { b, hermesAgents };
  });
  checks.onlineMs = Date.now() - tRun;
  const m = live.b.metrics;
  assert(Number.isFinite(m.cpu) && Number.isFinite(m.ram) && Number.isFinite(m.disk) && m.ram > 0 && m.disk > 0, "métricas no plausibles");
  assert(Math.abs(Date.now() - Date.parse(m.measuredAt)) < 60_000, "measuredAt no es reciente");
  checks.metrics = { cpu: m.cpu, ram: m.ram, disk: m.disk, load: m.load, uptimeDays: m.uptimeDays, measuredAt: m.measuredAt };
  checks.hermesAgents = live.hermesAgents.map((a) => `${a.name}:${a.state}`);
  checks.connector = { status: live.b.connector.status, hostname: live.b.connector.hostname, version: live.b.connector.version, terminalEnabled: live.b.connector.terminalEnabled };
  assert(live.b.connector.terminalEnabled === false, "la terminal completa debería estar deshabilitada por defecto");

  // 7. Solo lectura: `uptime` devuelve salida; un comando fuera de la allowlist no se ejecuta.
  const ro = await openTerminal();
  ro.send({ type: "term.open", mode: "readonly", cols: 100, rows: 30 });
  const ready = await ro.next((x) => x.type === "term.ready" || x.type === "term.error", "term.ready (solo lectura)");
  assert(ready.type === "term.ready" && ready.mode === "readonly", `apertura de solo lectura: ${JSON.stringify(ready)}`);
  assert(Array.isArray(ready.allowlist) && ready.allowlist.includes("uptime"), "term.ready sin allowlist");
  ro.send({ type: "term.exec", command: "uptime; id" });
  const rejected = await ro.next((x) => x.type === "term.error", "rechazo de comando fuera de la allowlist");
  checks.readonlyRejectsOther = rejected.message;
  ro.send({ type: "term.exec", command: "uptime" });
  const exit = await ro.next((x) => x.type === "term.exit", "fin de `uptime`");
  const uptimeOut = ro.output();
  assert(exit.code === 0 && /load average/.test(uptimeOut), `uptime sin salida esperada: ${JSON.stringify(uptimeOut.slice(0, 200))}`);
  checks.uptime = uptimeOut.trim().slice(0, 120);
  ro.send({ type: "term.close" });
  ro.ws.close();

  // 8. PTY rechazada mientras terminalEnabled = false (aunque se confirme).
  const denied = await openTerminal();
  denied.send({ type: "term.open", mode: "pty", cols: 80, rows: 24, confirm: true });
  const deny = await denied.next((x) => x.type === "term.error" || x.type === "term.ready", "rechazo de la PTY");
  assert(deny.type === "term.error", "la PTY se abrió con la terminal deshabilitada");
  checks.ptyRejected = deny.message;
  denied.ws.close();

  // 9. Habilitar la terminal completa → PTY real con `echo agents-city-ok`.
  const toggle = await api("PATCH", `/api/buildings/${BUILDING}/terminal`, { enabled: true });
  assert(toggle.status === 200 && toggle.json?.enabled === true, `PATCH terminal → ${toggle.status} ${toggle.text.slice(0, 200)}`);
  assert((await world()).connector?.terminalEnabled === true, "terminalEnabled no se reflejó en /api/world");
  const pty = await openTerminal();
  pty.send({ type: "term.open", mode: "pty", cols: 80, rows: 24 });
  const noConfirm = await pty.next((x) => x.type === "term.error" || x.type === "term.ready", "PTY sin confirmación");
  assert(noConfirm.type === "term.error", "la PTY se abrió sin confirmación explícita");
  pty.messages.length = 0;
  pty.send({ type: "term.open", mode: "pty", cols: 80, rows: 24, confirm: true });
  const ptyReady = await pty.next((x) => x.type === "term.ready" || x.type === "term.error", "term.ready (PTY)");
  assert(ptyReady.type === "term.ready" && ptyReady.mode === "pty", `apertura de PTY: ${JSON.stringify(ptyReady)}`);
  // El shell de login real del usuario carga sus rc y sondea el terminal (DA, anchos de glifo);
  // lo que se teclee durante ese arranque puede perderse. Se espera a que la salida se calme.
  const outputCount = () => pty.messages.filter((x) => x.type === "term.output").length;
  let seen = -1;
  let quietSince = Date.now();
  await waitFor(
    "prompt del shell (salida en calma)",
    () => {
      const n = outputCount();
      if (n !== seen) {
        seen = n;
        quietSince = Date.now();
      }
      return n > 0 && Date.now() - quietSince >= 1200;
    },
    20_000,
    100,
  );
  // El eco del tecleo contiene "echo agents-city-ok"; la SALIDA es la línea "agents-city-ok" sola
  // (bash con bracketed paste escribe "\x1b[?2004l\r" justo antes, de ahí [\r\n]).
  const plain = () => pty.output().replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  const echoed = () => /(^|[\r\n])agents-city-ok\r?\n/.test(plain());
  let attempts = 0;
  while (!echoed() && attempts < 3) {
    attempts += 1;
    pty.send({ type: "term.input", b64: b64("echo agents-city-ok\r") });
    await waitFor("salida de echo en la PTY", echoed, 5_000, 50).catch(() => null);
  }
  if (!echoed()) {
    throw new Failure(`sin salida de echo en la PTY; salida=${JSON.stringify(plain().slice(-300))}; mensajes=${JSON.stringify(pty.messages.filter((x) => x.type !== "term.output").slice(-5))}`);
  }
  checks.ptyInputAttempts = attempts;
  checks.ptyEcho = true;
  pty.send({ type: "term.close" });
  await pty.next((x) => x.type === "term.exit", "cierre de la PTY");
  pty.ws.close();

  // 10. Auditoría: descifrada por la API y cifrada en D1.
  const audit = await waitFor("entradas de auditoría", async () => {
    const res = await api("GET", `/api/audit?buildingId=${BUILDING}&limit=200`);
    assert(res.status === 200, `/api/audit → ${res.status}`);
    const has = (kind, pred) => res.json.some((e) => e.kind === kind && pred(e));
    const ok =
      has("connector.register", (e) => e.detail?.includes(connectorId)) &&
      has("terminal.open", (e) => e.mode === "readonly") &&
      has("command", (e) => e.mode === "readonly" && e.detail === "uptime") &&
      has("command", (e) => e.detail === "RECHAZADO: uptime; id") &&
      has("terminal.toggle", (e) => e.mode === "pty") &&
      has("terminal.open", (e) => e.mode === "pty") &&
      has("command", (e) => e.mode === "pty" && e.detail === "echo agents-city-ok") &&
      has("terminal.close", (e) => e.mode === "pty");
    return ok ? res.json : null;
  }, 10_000);
  assert(audit.every((e) => typeof e.detail === "string" && e.detail !== "[ilegible]"), "hay entradas de auditoría sin descifrar");
  const raw = await execFileP(
    WRANGLER,
    ["d1", "execute", "agents-city", "--local", "--persist-to", persist, "--config", CONFIG, "--json", "--command", "SELECT detail_ciphertext, detail_iv FROM audit_log"],
    { cwd: ROOT, env: { ...process.env, CI: "1" } },
  );
  const rows = JSON.parse(raw.stdout)[0].results;
  assert(rows.length === audit.length && rows.every((r) => r.detail_ciphertext && r.detail_iv), "filas de auditoría sin cifrar");
  assert(!raw.stdout.includes("agents-city-ok") && !raw.stdout.includes("uptime"), "texto en claro en audit_log");
  checks.audit = { entries: audit.length, kinds: [...new Set(audit.map((e) => e.kind))].sort(), encryptedAtRest: true };

  // 11. Revocar → el connector sale con el mensaje de revocado; el token no se reutiliza.
  const tRevoke = Date.now();
  const revoke = await api("POST", `/api/connectors/${connectorId}/revoke`);
  assert(revoke.status === 200, `revoke → ${revoke.status}`);
  await Promise.race([exited, sleep(20_000)]);
  assert(exitInfo !== null, "el connector sigue en marcha 20 s después de revocarlo");
  assert(exitInfo.code === 3, `el connector salió con ${JSON.stringify(exitInfo)} (se esperaba 3)`);
  assert(/connector revocado/.test(connectorLog), "falta el mensaje de revocado en la salida del connector");
  checks.revoked = { exitCode: exitInfo.code, exitMs: Date.now() - tRevoke };
  const after = await world();
  assert(after.connector?.status === "revoked" && after.connector.terminalEnabled === false, `estado tras revocar: ${JSON.stringify(after.connector)}`);
  const hermesAfter = after.floors.flatMap((f) => f.agents).filter((a) => a.source === "hermes");
  assert(hermesAfter.every((a) => a.state === "offline"), "los agentes de Hermes deberían quedar offline tras revocar");
  const auditAfter = await api("GET", `/api/audit?buildingId=${BUILDING}&limit=5`);
  assert(auditAfter.json?.some((e) => e.kind === "connector.revoke" && e.detail === `connector=${connectorId}`), "falta la entrada de auditoría de la revocación");
  const reuse = await api("POST", "/api/connectors/register", {
    token,
    fingerprint: { hostname: "e2e", os: "linux", arch: "amd64", version: "0.3.0" },
  });
  assert(reuse.status === 410 || reuse.status === 401, `reutilizar el token → ${reuse.status}`);
  const reuseCli = await execFileP(binary, ["register", "--url", BASE, "--token", token, "--config", join(tmp, "again.json")], { cwd: tmp }).catch((e) => e);
  assert(typeof reuseCli.code === "number" && reuseCli.code !== 0, "connector register aceptó un token ya usado");
  checks.tokenReuse = { http: reuse.status, cliExit: reuseCli.code };
}

try {
  await main();
  await finish({ pass: true, test: "connector-e2e" });
} catch (error) {
  await finish({
    pass: false,
    test: "connector-e2e",
    reason: error instanceof Error ? error.message : String(error),
    connectorLog: redact(connectorLog),
    wranglerLog: redact(wranglerLog),
  });
}
