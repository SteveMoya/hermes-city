// public/install.sh: se ejecuta SIEMPRE contra un PATH falso (stubs) y un INSTALL_ROOT temporal.
// Nunca toca el sistema real: curl, systemctl, useradd, sha256sum, id, uname... son stubs.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(__dirname, "../../public/install.sh");
const SECRET = "tok_S3cretValue-123";

let work: string;
let bin: string;
let root: string;
let fixtures: string;
let log: string;
let signingKey: string;
let signingPub: string;

const NAMESPACE = "agents-city-release";

/** Firma `file` (en `dir`) con ssh-keygen -Y sign y deja `file.sig` al lado. */
function signFile(dir: string, file: string, key: string): void {
  rmSync(join(dir, `${file}.sig`), { force: true });
  const out = spawnSync("ssh-keygen", ["-Y", "sign", "-q", "-f", key, "-n", NAMESPACE, file], { cwd: dir, encoding: "utf8" });
  if (out.status !== 0) throw new Error(`ssh-keygen sign: ${out.stderr}`);
}

function newKey(path: string): string {
  const out = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", path], { encoding: "utf8" });
  if (out.status !== 0) throw new Error(`ssh-keygen: ${out.stderr}`);
  return readFileSync(`${path}.pub`, "utf8").trim().split(" ").slice(0, 2).join(" ");
}

function stub(name: string, body: string): void {
  const file = join(bin, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

function setup(): void {
  work = mkdtempSync(join(tmpdir(), "ac-install-"));
  bin = join(work, "bin");
  root = join(work, "root");
  fixtures = join(work, "fixtures");
  log = join(work, "calls.log");
  for (const dir of [bin, root, fixtures]) mkdirSync(dir, { recursive: true });
  // Directorios de usuario que el instalador descubre para el PATH del servicio cuando corre como la
  // persona que instala (hermes en ~/.local/bin, shims de mise, cargo…).
  mkdirSync(join(work, ".local", "bin"), { recursive: true });
  mkdirSync(join(work, ".cargo", "bin"), { recursive: true });
  writeFileSync(log, "");
  // Artefactos «publicados»: binario + helper + SHA256SUMS (los sumas reales los calcula sha256sum del sistema).
  writeFileSync(join(fixtures, "agents-city-connector-linux-amd64"), "#!/bin/sh\necho 'connector-amd64 --managed'\n");
  writeFileSync(join(fixtures, "agents-city-connector-linux-arm64"), "#!/bin/sh\necho 'connector-arm64 --managed'\n");
  writeFileSync(join(fixtures, "agents-city-helper.sh"), "#!/bin/sh\necho helper\n");
  const sums = spawnSync("sha256sum", ["agents-city-connector-linux-amd64", "agents-city-connector-linux-arm64", "agents-city-helper.sh"], { cwd: fixtures, encoding: "utf8" });
  writeFileSync(join(fixtures, "SHA256SUMS"), sums.stdout);
  // La Release publica además SHA256SUMS.sig (firma ssh de la clave de releases); el instalador la exige.
  signingKey = join(work, "release_key");
  signingPub = newKey(signingKey);
  signFile(fixtures, "SHA256SUMS", signingKey);

  stub("id", `case "$1" in -u) echo "\${FAKE_UID:-0}";; *) [ -n "\${FAKE_USER_EXISTS:-}" ];; esac`);
  stub("uname", `[ "$1" = "-m" ] && echo "\${FAKE_ARCH:-x86_64}" || echo Linux`);
  stub("curl", `echo "curl $*" >> "$STUB_LOG"
out=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; -*) shift;; *) url="$1"; shift;; esac; done
echo "$url" >> "$STUB_LOG"
[ -n "\${FAKE_CURL_FAIL:-}" ] && exit 22
cp "$FIXTURES/$(basename "$url")" "$out"`);
  // getent group docker: existe solo si FAKE_DOCKER_GROUP está definida (Docker instalado en el servidor).
  // getent group … (Docker/ClamAV instalados) y getent passwd … (la cuenta que hizo sudo). El home
  // del passwd es $HOME del propio test —existe— salvo FAKE_PASSWD_HOME; FAKE_PASSWD_MISSING simula
  // una cuenta que no está.
  stub(
    "getent",
    `case "$1" in
  group) { { [ "$2" = docker ] && [ -n "\${FAKE_DOCKER_GROUP:-}" ]; } || { [ "$2" = clamav ] && [ -n "\${FAKE_CLAMAV_GROUP:-}" ]; }; } ;;
  passwd) [ -n "\${FAKE_PASSWD_MISSING:-}" ] && [ "$2" = "\${FAKE_PASSWD_MISSING}" ] && exit 2
          echo "$2:x:1000:1000::\${FAKE_PASSWD_HOME:-$HOME}:\${FAKE_PASSWD_SHELL:-/bin/bash}" ;;
  *) exit 2 ;;
esac`,
  );
  for (const name of ["usermod", "gpasswd"]) stub(name, `echo "${name} $*" >> "$STUB_LOG"\nexit 0`);
  for (const name of ["useradd", "userdel", "groupdel", "chown", "apt-get", "dnf", "pacman"]) {
    stub(name, `echo "${name} $*" >> "$STUB_LOG"\nexit 0`);
  }
  // visudo -cf <fichero>: FAKE_VISUDO_FAIL lo rechaza todo; FAKE_VISUDO_SUDO_RS imita a sudo-rs, que no
  // conoce `Defaults … requiretty` («unknown setting») y acepta el resto de la regla.
  stub(
    "visudo",
    `echo "visudo $*" >> "$STUB_LOG"
for f in "$@"; do :; done
if [ -n "\${FAKE_VISUDO_FAIL:-}" ]; then echo "visudo: stub: regla rechazada" >&2; exit 1; fi
if [ -n "\${FAKE_VISUDO_SUDO_RS:-}" ] && grep -q requiretty "$f"; then
  echo "$f:2:30: syntax error: unknown setting: 'requiretty'" >&2; exit 1
fi
exit 0`,
  );
  // runuser: emula `register` escribiendo la config que indique --config (salvo FAKE_REGISTER_FAIL,
  // que simula un token caducado o ya usado).
  stub(
    "runuser",
    `echo "runuser $*" >> "$STUB_LOG"
cfg=""
case " $* " in *" register "*) ;; *) exit "\${FAKE_PERMISSIONS_FAIL:-0}" ;; esac
while [ $# -gt 0 ]; do case "$1" in --config) cfg="$2"; shift 2;; *) shift;; esac; done
[ -n "\${FAKE_REGISTER_FAIL:-}" ] && exit 1
[ -n "$cfg" ] && printf '%s\\n' '{"url":"registro-nuevo"}' > "$cfg"
exit 0`,
  );
  // systemctl: FAKE_SERVICE_DEAD simula que el servicio no queda activo tras el arranque.
  stub(
    "systemctl",
    `echo "systemctl $*" >> "$STUB_LOG"
[ "$1" = is-active ] && [ -n "\${FAKE_SERVICE_DEAD:-}" ] && exit 3
exit 0`,
  );
}

function run(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync("/bin/sh", [SCRIPT, ...args], {
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, INSTALL_ROOT: root, STUB_LOG: log, FIXTURES: fixtures, HOME: work, AGENTS_CITY_SIGNING_PUBKEY: signingPub, ...env },
  });
  return { ...result, out: `${result.stdout}${result.stderr}`, calls: readFileSync(log, "utf8") };
}

const base = ["--url", "https://vps-demo.example", "--token", SECRET];
const callsTo = (calls: string, command: string) => calls.split("\n").filter((l) => l.startsWith("runuser") && l.includes(` ${command} `));
const installed = (path: string) => existsSync(join(root, path));

beforeEach(setup);
afterEach(() => rmSync(work, { recursive: true, force: true }));

describe("public/install.sh", () => {
  it("es sintácticamente válido (sh -n)", () => {
    const check = spawnSync("sh", ["-n", SCRIPT], { encoding: "utf8" });
    expect(check.status, check.stderr).toBe(0);
  });

  it("se niega a correr sin root y no toca nada", () => {
    const r = run(base, { FAKE_UID: "1000" });
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/root/i);
    expect(installed("usr/local/bin/agents-city-connector")).toBe(false);
    expect(r.calls).not.toContain("useradd");
  });

  it("rechaza arquitecturas desconocidas con un mensaje claro", () => {
    const r = run(base, { FAKE_ARCH: "riscv64" });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("riscv64");
    expect(r.out).toMatch(/arquitectura/i);
    expect(r.calls).not.toContain("curl");
  });

  it.each([
    ["opción desconocida", [...base, "--bogus"]],
    ["falta --url", ["--token", SECRET]],
    ["url sin https", ["--url", "http://vps-demo.example", "--token", SECRET]],
    ["url con inyección", ["--url", "https://x.example;reboot", "--token", SECRET]],
    ["token con inyección", ["--url", "https://vps-demo.example", "--token", "a;touch /tmp/pwn"]],
    ["token con sustitución", ["--url", "https://vps-demo.example", "--token", "$(id)"]],
    ["versión inválida", [...base, "--version", "v1;rm"]],
    ["--token sin valor", ["--url", "https://vps-demo.example", "--token"]],
  ])("rechaza argumentos inválidos: %s", (_name, args) => {
    const r = run(args);
    expect(r.status).not.toBe(0);
    expect(r.calls).not.toContain("curl");
    expect(installed("usr/local/bin/agents-city-connector")).toBe(false);
  });

  it.each([["gestionado", []], ["--locked", ["--locked"]]])("reinstalar (%s) reinicia el servicio en marcha, con los permisos y la unidad ya escritos", (_name, extra) => {
    // `enable --now` no toca un servicio activo: el proceso viejo seguiría con su modo anterior.
    expect(run(base).status).toBe(0);
    const r = run(["--url", "https://vps-demo.example", ...extra]);
    expect(r.status, r.out).toBe(0);
    const lines = r.calls.trim().split("\n");
    const restart = lines.lastIndexOf("systemctl restart agents-city-connector.service");
    expect(restart).toBeGreaterThan(lines.lastIndexOf("systemctl daemon-reload"));
    expect(restart).toBeGreaterThan(lines.findLastIndex((l) => l.includes(" permissions --")));
    expect(lines).toContain("systemctl enable agents-city-connector.service");
  });

  it("instala sin imprimir el token ni dejarlo en la unidad systemd", () => {
    const r = run([...base, "--version", "v1.2.3"]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain(SECRET);
    expect(readFileSync(join(root, "etc/systemd/system/agents-city-connector.service"), "utf8")).not.toContain(SECRET);
    expect(r.calls).toContain("https://github.com/SteveMoya/hermes-city/releases/download/v1.2.3/agents-city-connector-linux-amd64");
    expect(r.calls).toContain("useradd");
    expect(r.calls).toContain("systemctl restart agents-city-connector.service");
    // register: el token entra por stdin (--token-stdin), nunca por argv (visible en `ps`).
    const register = callsTo(r.calls, "register");
    expect(register).toHaveLength(1);
    expect(register[0]).toContain("register --url https://vps-demo.example --token-stdin");
    expect(register[0]).not.toContain(SECRET);
    expect(register[0]).toContain("--config /var/lib/agents-city/connector.json.new".replace("/var", join(root, "var")));
    expect(statSync(join(root, "usr/local/bin/agents-city-connector")).mode & 0o777).toBe(0o755);
  });

  it("usa latest por defecto y elige el binario arm64 en aarch64", () => {
    const r = run(base, { FAKE_ARCH: "aarch64" });
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toContain("/releases/latest/download/agents-city-connector-linux-arm64");
  });

  it("aborta sin instalar nada si el checksum no coincide", () => {
    writeFileSync(join(fixtures, "SHA256SUMS"), `${"0".repeat(64)}  agents-city-connector-linux-amd64\n${"0".repeat(64)}  agents-city-helper.sh\n`);
    signFile(fixtures, "SHA256SUMS", signingKey); // firma válida: debe fallar por el checksum, no por la firma
    const r = run(base);
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/checksum/i);
    expect(installed("usr/local/bin/agents-city-connector")).toBe(false);
    expect(r.calls).not.toContain("useradd");
  });

  it("aborta si falla la descarga", () => {
    const r = run(base, { FAKE_CURL_FAIL: "1" });
    expect(r.status).not.toBe(0);
    expect(installed("usr/local/bin/agents-city-connector")).toBe(false);
  });

  it("--locked sin --allow-actions: sin helper, sin sudoers y NoNewPrivileges activo", () => {
    const r = run([...base, "--locked"]);
    expect(r.status, r.out).toBe(0);
    expect(installed("usr/local/libexec/agents-city-helper")).toBe(false);
    expect(installed("etc/sudoers.d/agents-city")).toBe(false);
    const unit = readFileSync(join(root, "etc/systemd/system/agents-city-connector.service"), "utf8");
    expect(unit).toContain("NoNewPrivileges=yes");
    for (const line of ["User=agentscity", "Restart=always", "RestartSec=5", "ProtectSystem=strict", "ProtectHome=read-only", "PrivateTmp=yes", "ReadWritePaths="]) {
      expect(unit).toContain(line);
    }
    expect(unit).not.toContain("--allow-pty");
    // Explícito: así una reinstalación sin --allow-actions anula el permiso guardado en connector.json.
    expect(unit).toContain("--allow-actions=false");
    expect(unit).not.toContain("--allow-actions=true");
  });

  it("--locked --allow-pty --allow-actions: helper root:root 0755, sudoers 0440 mínimo, sin NoNewPrivileges", () => {
    const r = run([...base, "--locked", "--allow-pty", "--allow-actions"]);
    expect(r.status, r.out).toBe(0);
    const helper = join(root, "usr/local/libexec/agents-city-helper");
    expect(statSync(helper).mode & 0o777).toBe(0o755);
    expect(r.calls).toMatch(/chown root:root .*agents-city-helper/);
    const sudoersPath = join(root, "etc/sudoers.d/agents-city");
    expect(statSync(sudoersPath).mode & 0o777).toBe(0o440);
    const sudoers = readFileSync(sudoersPath, "utf8");
    const rules = sudoers.split("\n").filter((l) => l.trim() && !l.startsWith("#"));
    // Subcomandos explícitos: ninguna regla da al servicio el helper con argumentos arbitrarios.
    const rule = rules.find((l) => /^agentscity\s+ALL=\(root\)\s+NOPASSWD:/.test(l)) ?? "";
    const grants = rule.replace(/^.*NOPASSWD:\s*/, "").split(",").map((g) => g.trim());
    expect(grants.map((g) => g.replace(/^\S*agents-city-helper\s*/, ""))).toEqual(["updates-apply", "reboot", "kill *", "self-update *", "install-clamav", "clean-cache", "shutdown", "install-crowdsec", "crowdsec-status", "crowdsec-enroll"]);
    expect(sudoers).not.toMatch(/ALL=\(ALL\)|NOPASSWD:\s*ALL/);
    expect(r.calls).toContain("visudo -cf");
    const unit = readFileSync(join(root, "etc/systemd/system/agents-city-connector.service"), "utf8");
    expect(unit).not.toContain("NoNewPrivileges");
    // El helper corre con sudo dentro del mismo espacio de nombres: ProtectSystem/PrivateTmp/ReadWritePaths
    // dejarían /usr, /etc y /var en solo lectura (apt/pacman fallarían) y /tmp vacío para el antivirus.
    for (const forbidden of ["ProtectSystem", "PrivateTmp", "ReadWritePaths"]) expect(unit).not.toContain(forbidden);
    expect(unit).toContain("ProtectHome=read-only");
    expect(unit).toContain("--allow-pty");
    expect(unit).toContain("--allow-actions=true");
    expect(callsTo(r.calls, "permissions")[0]).toContain("permissions --locked");
    expect(callsTo(r.calls, "permissions")[0]).toContain("--allow-actions");
  });

  // --allow-files implica --allow-actions: el almacenamiento es una acción de administración y sin
  // acciones el connector no lo expone. El instalador lo activa solo, para no dejar el flag inútil.
  it("--allow-files implica --allow-actions y llega a los permisos", () => {
    const r = run([...base, "--allow-files=/srv/app,/var/www"]);
    expect(r.status, r.out).toBe(0);
    expect(installed("etc/sudoers.d/agents-city")).toBe(true);
    expect(installed("usr/local/libexec/agents-city-helper")).toBe(true);
    const permissions = callsTo(r.calls, "permissions");
    expect(permissions).toHaveLength(1);
    expect(permissions[0]).toContain("--allow-actions");
    expect(permissions[0]).toContain("--allow-files /srv/app,/var/www");
  });

  it("--allow-files-write llega a los permisos", () => {
    const r = run([...base, "--allow-files=/srv/app", "--allow-files-write"]);
    expect(r.status, r.out).toBe(0);
    const register = callsTo(r.calls, "permissions")[0] ?? "";
    expect(register).toContain("--allow-files /srv/app");
    expect(register).toContain("--allow-files-write");
  });

  // Todo el sistema es un flag aparte: `--allow-files=/` sigue rechazado para que un slash pegado por
  // descuido no abra el servidor entero.
  it("--allow-files-all abre todo el sistema y llega a los permisos", () => {
    const r = run([...base, "--allow-files-all"]);
    expect(r.status, r.out).toBe(0);
    const register = callsTo(r.calls, "permissions")[0] ?? "";
    expect(register).toContain("--allow-actions");
    expect(register).toContain("--allow-files-all");
    expect(register).not.toContain("--allow-files ");
    expect(r.out).toMatch(/--allow-files-all activa --allow-actions/);
  });

  it("--allow-files-all con --allow-files-write se persiste", () => {
    const r = run([...base, "--allow-files-all", "--allow-files-write"]);
    expect(r.status, r.out).toBe(0);
    const register = callsTo(r.calls, "permissions")[0] ?? "";
    expect(register).toContain("--allow-files-all");
    expect(register).toContain("--allow-files-write");
  });

  it.each([
    ["--allow-files-write sin --allow-files", [...base, "--allow-files-write"]],
    ["ruta relativa", [...base, "--allow-files=srv/app"]],
    ["ruta con ..", [...base, "--allow-files=/srv/../etc"]],
    ["ruta raíz", [...base, "--allow-files=/"]],
    ["lista vacía", [...base, "--allow-files="]],
    ["caracteres no permitidos", [...base, "--allow-files=/srv/app;reboot"]],
  ])("rechaza --allow-files inválido: %s", (_name, args) => {
    const r = run(args);
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/--allow-files/);
    expect(r.calls).not.toContain("curl");
    expect(installed("usr/local/bin/agents-city-connector")).toBe(false);
  });

  // Regresión: sudo-rs (Ubuntu reciente) rechazaba `Defaults!<helper> !requiretty` y el instalador abortaba.
  // La regla debe ser válida con sudo-rs y conservar el significado de los flags con el sudo clásico.
  const GRANTS = ["updates-apply", "reboot", "kill *", "self-update *", "install-clamav", "clean-cache", "shutdown", "install-crowdsec", "crowdsec-status", "crowdsec-enroll"];
  const grantsOf = (sudoers: string) => {
    const rule = sudoers.split("\n").find((l) => /^agentscity\s+ALL=\(root\)\s+NOPASSWD:/.test(l)) ?? "";
    return rule.replace(/^.*NOPASSWD:\s*/, "").split(",").map((g) => g.trim().replace(/^\S*agents-city-helper\s*/, ""));
  };

  describe.each([
    ["solo --allow-actions", ["--allow-actions"]],
    ["--allow-actions con --allow-files=<dir>", ["--allow-actions", "--allow-files=/srv/app,/var/www"]],
    ["--allow-files-all", ["--allow-files-all"]],
    ["panel completo (--allow-pty --allow-actions --allow-files-all --allow-files-write --no-docker-group)", ["--allow-pty", "--allow-actions", "--allow-files-all", "--allow-files-write", "--no-docker-group"]],
  ])("regla de sudoers con --locked y %s", (_name, extra) => {
    const flags = ["--locked", ...extra];
    it("sudo-rs: sin requiretty, mismos permisos, 0440, termina en salto de línea", () => {
      const r = run([...base, ...flags], { FAKE_VISUDO_SUDO_RS: "1" });
      expect(r.status, r.out).toBe(0);
      const file = join(root, "etc/sudoers.d/agents-city");
      expect(statSync(file).mode & 0o777).toBe(0o440);
      const sudoers = readFileSync(file, "utf8");
      expect(sudoers).not.toContain("requiretty");
      expect(sudoers.endsWith("\n")).toBe(true);
      expect(grantsOf(sudoers)).toEqual(GRANTS);
      expect(sudoers).not.toMatch(/ALL=\(ALL\)|NOPASSWD:\s*ALL/);
      expect(sudoers).not.toContain(SECRET);
      expect(installed("etc/sudoers.d/agents-city.new")).toBe(false);
    });

    it("sudo clásico: conserva `!requiretty` y los mismos permisos", () => {
      const r = run([...base, ...flags]);
      expect(r.status, r.out).toBe(0);
      const sudoers = readFileSync(join(root, "etc/sudoers.d/agents-city"), "utf8");
      expect(sudoers).toContain("Defaults!/usr/local/libexec/agents-city-helper !requiretty");
      expect(grantsOf(sudoers)).toEqual(GRANTS);
      expect(r.calls.match(/visudo -cf/g)).toHaveLength(1);
    });
  });

  it("si visudo rechaza la regla, el error muestra la regla y la salida de visudo, sin el token", () => {
    const r = run([...base, "--locked", "--allow-actions"], { FAKE_VISUDO_FAIL: "1" });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("regla de sudoers generada");
    expect(r.out).toContain("agentscity ALL=(root) NOPASSWD: /usr/local/libexec/agents-city-helper updates-apply");
    expect(r.out).toContain("salida de visudo");
    expect(r.out).toContain("visudo: stub: regla rechazada");
    expect(r.out).not.toContain(SECRET);
  });

  it("si visudo rechaza el sudoers, lo borra y aborta", () => {
    const r = run([...base, "--locked", "--allow-actions"], { FAKE_VISUDO_FAIL: "1" });
    expect(r.status).not.toBe(0);
    expect(installed("etc/sudoers.d/agents-city")).toBe(false);
    expect(r.calls).not.toContain("systemctl enable");
  });

  it("sin --token conserva el registro existente y actualiza el binario", () => {
    expect(run(base).status).toBe(0);
    const config = join(root, "var/lib/agents-city/connector.json");
    mkdirSync(join(root, "var/lib/agents-city"), { recursive: true });
    writeFileSync(config, '{"existing":true}');
    writeFileSync(log, "");
    writeFileSync(join(fixtures, "agents-city-connector-linux-amd64"), "#!/bin/sh\necho 'nuevo --managed'\n");
    const sums = spawnSync("sha256sum", ["agents-city-connector-linux-amd64", "agents-city-connector-linux-arm64", "agents-city-helper.sh"], { cwd: fixtures, encoding: "utf8" });
    writeFileSync(join(fixtures, "SHA256SUMS"), sums.stdout);
    signFile(fixtures, "SHA256SUMS", signingKey);
    const second = run(["--url", "https://vps-demo.example"], { FAKE_USER_EXISTS: "1" });
    expect(second.status, second.out).toBe(0);
    expect(readFileSync(join(root, "usr/local/bin/agents-city-connector"), "utf8")).toContain("nuevo");
    expect(readFileSync(config, "utf8")).toBe('{"existing":true}');
    expect(callsTo(second.calls, "register")).toHaveLength(0);
    // Reinstalar sin --allow-*: el connector decide conservar lo que fijó el panel.
    expect(callsTo(second.calls, "permissions")[0]).toMatch(/permissions --managed --config \S+connector\.json$/);
    expect(second.calls).toContain(`chown -h agentscity ${config}`);
    expect(second.calls).not.toContain("useradd");
  });

  // El fallo reportado: instalar, desinstalar sin --purge (o revocar) y reinstalar dejaba el
  // connector.json viejo con un secreto ya invalidado, el instalador decía «listo» y el panel seguía
  // en «sin connector». Un --token *** significa «regístrame ahora».
  it("con --token nuevo reemplaza el registro anterior aunque exista", () => {
    const config = join(root, "var/lib/agents-city/connector.json");
    mkdirSync(join(root, "var/lib/agents-city"), { recursive: true });
    writeFileSync(config, '{"url":"registro-revocado"}');
    const r = run(base, { FAKE_USER_EXISTS: "1" });
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(config, "utf8")).toContain("registro-nuevo");
    expect(existsSync(`${config}.new`)).toBe(false);
    const register = callsTo(r.calls, "register");
    expect(register).toHaveLength(1);
    expect(register[0]).toContain(`--config ${config}.new`);
    expect(r.out).toContain("registro nuevo guardado");
    expect(r.calls).toContain("systemctl restart agents-city-connector.service");
  });

  it("si el registro falla no arranca nada y conserva el anterior intacto", () => {
    const config = join(root, "var/lib/agents-city/connector.json");
    mkdirSync(join(root, "var/lib/agents-city"), { recursive: true });
    writeFileSync(config, '{"existing":true}');
    const r = run(base, { FAKE_USER_EXISTS: "1", FAKE_REGISTER_FAIL: "1" });
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/token/i);
    expect(readFileSync(config, "utf8")).toBe('{"existing":true}');
    expect(existsSync(`${config}.new`)).toBe(false);
    expect(r.calls).not.toContain("systemctl restart");
    expect(r.out).not.toContain("listo");
  });

  // `systemctl restart` devuelve 0 aunque el servicio muera al instante: sin comprobarlo el
  // instalador decía «listo» con el conector caído.
  it("no dice «listo» si el servicio no queda activo", () => {
    const r = run(base, { FAKE_SERVICE_DEAD: "1" });
    expect(r.status).not.toBe(0);
    expect(r.out).not.toContain("listo");
    expect(r.out).toContain("agents-city-connector.service");
  }, 20_000);

  it("--uninstall sin instalación previa no falla", () => {
    const r = run(["--uninstall"]);
    expect(r.status, r.out).toBe(0);
    expect(r.calls).not.toContain("curl");
  });

  it("--uninstall borra servicio, binario, helper y sudoers; --purge también config y usuario", () => {
    expect(run([...base, "--allow-actions"]).status).toBe(0);
    const keep = run(["--uninstall"], { FAKE_USER_EXISTS: "1" });
    expect(keep.status, keep.out).toBe(0);
    for (const path of ["usr/local/bin/agents-city-connector", "usr/local/libexec/agents-city-helper", "etc/sudoers.d/agents-city", "etc/systemd/system/agents-city-connector.service"]) {
      expect(installed(path), path).toBe(false);
    }
    expect(keep.calls).toContain("systemctl disable --now agents-city-connector.service");
    expect(installed("var/lib/agents-city")).toBe(true);
    expect(keep.calls).not.toContain("userdel");
    const purge = run(["--uninstall", "--purge"], { FAKE_USER_EXISTS: "1" });
    expect(purge.status, purge.out).toBe(0);
    expect(installed("var/lib/agents-city")).toBe(false);
    expect(purge.calls).toContain("userdel agentscity");
  });

  it("--uninstall exige root", () => {
    expect(run(["--uninstall"], { FAKE_UID: "1000" }).status).not.toBe(0);
  });

  it("--with-clamav usa el gestor de paquetes detectado", () => {
    stubManager();
    const r = run([...base, "--with-clamav"]);
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toMatch(/apt-get install -y clamav/);
  });
});

function stubManager(): void {
  // En el PATH falso solo existe apt-get (el resto de gestores se eliminan para que la detección sea determinista).
  for (const name of ["dnf", "pacman"]) rmSync(join(bin, name), { force: true });
}

describe("firma de la Release (SHA256SUMS.sig)", () => {
  beforeEach(setup);
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const nothingInstalled = (): boolean => !existsSync(join(root, "usr/local/bin/agents-city-connector"));

  it("con una firma válida instala y lo dice", () => {
    const r = run(base);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("firma verificada");
  });

  it("sin SHA256SUMS.sig aborta sin instalar nada", () => {
    rmSync(join(fixtures, "SHA256SUMS.sig"));
    const r = run(base);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("SHA256SUMS.sig");
    expect(nothingInstalled()).toBe(true);
  });

  it("una firma de otra clave aborta sin instalar nada", () => {
    newKey(join(work, "otra"));
    signFile(fixtures, "SHA256SUMS", join(work, "otra"));
    const r = run(base);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("firma");
    expect(nothingInstalled()).toBe(true);
  });

  it("un SHA256SUMS alterado después de firmar aborta aunque sus sumas cuadren con los ficheros", () => {
    // Un atacante con el origen de la Release cambia el binario Y el SHA256SUMS, pero no puede firmar.
    writeFileSync(join(fixtures, "agents-city-connector-linux-amd64"), "#!/bin/sh\necho malicioso\n");
    const sums = spawnSync("sha256sum", ["agents-city-connector-linux-amd64", "agents-city-connector-linux-arm64", "agents-city-helper.sh"], { cwd: fixtures, encoding: "utf8" });
    writeFileSync(join(fixtures, "SHA256SUMS"), sums.stdout);
    const r = run(base);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("firma");
    expect(nothingInstalled()).toBe(true);
  });

  it("la clave de confianza no se puede sustituir por entorno fuera del modo de pruebas", () => {
    // Sin INSTALL_ROOT (instalación real) se ignora AGENTS_CITY_SIGNING_PUBKEY: aquí aborta por usar la clave embebida.
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).toMatch(/INSTALL_ROOT[^\n]*AGENTS_CITY_SIGNING_PUBKEY|AGENTS_CITY_SIGNING_PUBKEY[^\n]*INSTALL_ROOT/);
  });
});

describe("grupo docker del usuario de servicio", () => {
  beforeEach(setup);
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  it("con Docker instalado añade al usuario de servicio al grupo docker y avisa de lo que implica", () => {
    const r = run(base, { FAKE_DOCKER_GROUP: "1" });
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toContain("usermod -aG docker agentscity");
    expect(r.out).toMatch(/docker/i);
    expect(r.out).toContain("--no-docker-group");
  });

  // Sin pertenencia al grupo clamav, `clamscan` no puede leer la base de firmas y el escaneo del panel
  // muere con código 2 «Failed to load database».
  it("con ClamAV instalado añade al usuario del servicio al grupo clamav", () => {
    const r = run([...base, "--allow-actions"], { FAKE_CLAMAV_GROUP: "1" });
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toContain("usermod -aG clamav agentscity");
    expect(r.out).toMatch(/grupo clamav/);
  });

  it("sin grupo clamav no lo menciona", () => {
    const r = run([...base, "--allow-actions"]);
    expect(r.status, r.out).toBe(0);
    expect(r.calls).not.toContain("usermod -aG clamav agentscity");
  });

  it("sin grupo docker (Docker no instalado) no toca grupos", () => {
    const r = run(base);
    expect(r.status, r.out).toBe(0);
    expect(r.calls).not.toContain("usermod");
    expect(r.calls).not.toContain("gpasswd");
  });

  it("--no-docker-group no lo añade y retira una pertenencia anterior", () => {
    const r = run([...base, "--no-docker-group"], { FAKE_DOCKER_GROUP: "1" });
    expect(r.status, r.out).toBe(0);
    expect(r.calls).not.toContain("usermod -aG docker");
    expect(r.calls).toContain("gpasswd -d agentscity docker");
  });

  it("--run-as-current usa los grupos de ese usuario: no se modifica ninguno", () => {
    const r = run([...base, "--run-as-current"], { FAKE_DOCKER_GROUP: "1", SUDO_USER: "steve" });
    expect(r.status, r.out).toBe(0);
    expect(r.calls).not.toContain("usermod");
  });
});

// El panel administra una máquina que tiene dueño. Correr como `agentscity` (usuario de sistema sin
// shell y con el home de solo lectura) deja fuera lo que se quiere administrar: `hermes` no está en
// su PATH, no puede leer `~/.config` y la terminal abre bash en vez de zsh. El modo por defecto pasa
// a ser la cuenta que ejecutó `sudo`, con su entorno declarado en la unidad.
describe("usuario del servicio: heredar la configuración de quien instala", () => {
  beforeEach(setup);
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const unitText = () => readFileSync(join(root, "etc/systemd/system/agents-city-connector.service"), "utf8");

  it("por defecto corre como quien hizo sudo, con su HOME, su SHELL y su PATH", () => {
    const r = run([...base, "--allow-actions"], { SUDO_USER: "steve" });
    expect(r.status, r.out).toBe(0);
    const unit = unitText();
    expect(unit).toContain("User=steve");
    expect(unit).toContain(`Environment=HOME=${work}`);
    expect(unit).toContain("Environment=SHELL=/bin/bash");
    // Los directorios de la persona que existen de verdad entran en el PATH: así `hermes` y los shims
    // de mise se resuelven sin depender de un .zshrc que systemd no lee.
    expect(unit).toContain(`Environment=PATH=${work}/.local/bin:${work}/.cargo/bin:`);
    expect(unit).toMatch(/Environment=PATH=.*:\/usr\/local\/sbin:\/usr\/local\/bin:\/usr\/sbin:\/usr\/bin:\/sbin:\/bin$/m);
    // El home tiene que poder escribirse: Hermes guarda su estado en ~/.hermes.
    expect(unit).toContain("ProtectHome=no");
    expect(r.calls).not.toContain("useradd");
  });

  it("--path-extra añade directorios al PATH del servicio", () => {
    mkdirSync(join(work, "opt-tools"), { recursive: true });
    const r = run([...base, "--allow-actions", `--path-extra=${join(work, "opt-tools")}`], { SUDO_USER: "steve" });
    expect(r.status, r.out).toBe(0);
    expect(unitText()).toContain(`${work}/opt-tools:`);
  });

  it("--run-as-service conserva el usuario de sistema encerrado", () => {
    const r = run([...base, "--run-as-service"], { SUDO_USER: "steve" });
    expect(r.status, r.out).toBe(0);
    const unit = unitText();
    expect(unit).toContain("User=agentscity");
    expect(unit).toContain("ProtectHome=read-only");
    expect(unit).not.toContain("Environment=HOME=");
    expect(unit).not.toContain("Environment=PATH=");
    expect(r.calls).toContain("useradd --system");
  });

  it("sin SUDO_USER (root directo) usa el usuario de sistema: no adivina una cuenta", () => {
    const r = run(base);
    expect(r.status, r.out).toBe(0);
    expect(unitText()).toContain("User=agentscity");
    expect(r.calls).toContain("useradd --system");
  });

  it("aborta y no instala nada si la cuenta no existe, no tiene home o no tiene shell", () => {
    const missing = run(base, { SUDO_USER: "steve", FAKE_PASSWD_MISSING: "steve" });
    expect(missing.status).not.toBe(0);
    expect(missing.out).toContain("steve");
    expect(installed("usr/local/bin/agents-city-connector")).toBe(false);

    const noHome = run(base, { SUDO_USER: "steve", FAKE_PASSWD_HOME: join(work, "no-existe") });
    expect(noHome.status).not.toBe(0);
    expect(noHome.out).toContain("home");
    expect(installed("usr/local/bin/agents-city-connector")).toBe(false);

    const noShell = run(base, { SUDO_USER: "steve", FAKE_PASSWD_SHELL: "/usr/sbin/nologin" });
    expect(noShell.status).not.toBe(0);
    expect(noShell.out).toMatch(/nologin|shell/i);
    expect(installed("usr/local/bin/agents-city-connector")).toBe(false);
  });

  it("--uninstall nunca borra la cuenta de una persona", () => {
    expect(run([...base, "--allow-actions"], { SUDO_USER: "steve" }).status).toBe(0);
    const r = run(["--uninstall", "--purge"], { SUDO_USER: "steve" });
    expect(r.status, r.out).toBe(0);
    expect(r.calls).not.toContain("userdel steve");
  });
});

// Permisos gestionados (modo por defecto): se cambian desde el panel sin volver a tocar el servidor.
describe("permisos desde el panel", () => {
  beforeEach(setup);
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const unitText = () => readFileSync(join(root, "etc/systemd/system/agents-city-connector.service"), "utf8");

  it("por defecto: --managed en la unidad, helper y sudoers listos y ningún permiso activado", () => {
    const r = run(base);
    expect(r.status, r.out).toBe(0);
    const unit = unitText();
    expect(unit).toMatch(/^ExecStart=.* run --config \S+ --managed$/m);
    expect(unit).not.toContain("--allow-");
    for (const forbidden of ["NoNewPrivileges", "ProtectSystem", "PrivateTmp"]) expect(unit).not.toContain(forbidden);
    expect(callsTo(r.calls, "permissions")).toHaveLength(1);
    expect(r.calls).not.toContain("--allow-");
    expect(installed("usr/local/libexec/agents-city-helper")).toBe(true);
    const rules = readFileSync(join(root, "etc/sudoers.d/agents-city"), "utf8").split("\n").filter((l) => l.includes("NOPASSWD"));
    expect(rules).toEqual(["agentscity ALL=(root) NOPASSWD: /usr/local/libexec/agents-city-helper"]);
  });

  it("los --allow-* son el estado inicial, no flags de la unidad", () => {
    const r = run([...base, "--allow-pty", "--allow-files=/srv/app", "--allow-files-write"]);
    expect(r.status, r.out).toBe(0);
    expect(unitText()).not.toContain("--allow-");
    expect(callsTo(r.calls, "permissions")[0]).toMatch(/permissions --managed .*--allow-actions --allow-files \/srv\/app --allow-files-write --allow-pty$/);
    expect(callsTo(r.calls, "register")[0]).not.toContain("--allow-");
  });

  it("--locked deja en la unidad la marca que impide gestionarlo desde el panel; sin él no está", () => {
    expect(run([...base, "--locked", "--allow-actions"]).status).toBe(0);
    expect(unitText()).toMatch(/^# agents-city-mode: locked$/m);
    expect(run(base).status).toBe(0);
    expect(unitText()).not.toContain("agents-city-mode");
  });

  it("una reinstalación a medias desde el panel no puede deshacer la instalación nueva", () => {
    const stale = ["etc/systemd/system/agents-city-connector.service.prev", "etc/sudoers.d/agents-city.prev"];
    for (const path of stale) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), "anterior");
    }
    expect(run([...base, "--locked", "--allow-actions"]).status).toBe(0);
    for (const path of stale) expect(installed(path), path).toBe(false);
  });

  const publishOldConnector = () => {
    writeFileSync(join(fixtures, "agents-city-connector-linux-amd64"), "#!/bin/sh\necho antiguo\n");
    const sums = spawnSync("sha256sum", ["agents-city-connector-linux-amd64", "agents-city-connector-linux-arm64", "agents-city-helper.sh"], { cwd: fixtures, encoding: "utf8" });
    writeFileSync(join(fixtures, "SHA256SUMS"), sums.stdout);
    signFile(fixtures, "SHA256SUMS", signingKey);
  };

  it("una Release sin permisos gestionados aborta antes de cambiar nada", () => {
    publishOldConnector();
    const r = run(base);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("--locked");
    for (const path of ["usr/local/bin/agents-city-connector", "usr/local/bin/agents-city-connector.new", "etc/sudoers.d/agents-city"]) expect(installed(path), path).toBe(false);
    expect(r.calls).not.toContain("useradd");
    expect(r.calls).not.toContain("runuser");
  });

  it("esa Release sigue instalándose con --locked, con los permisos en el registro", () => {
    publishOldConnector();
    const r = run([...base, "--locked", "--allow-files=/srv/app"]);
    expect(r.status, r.out).toBe(0);
    expect(callsTo(r.calls, "register")[0]).toContain("--allow-actions --allow-files /srv/app");
    expect(callsTo(r.calls, "permissions")).toHaveLength(0);
  });

  it("si no se pueden guardar los permisos no arranca el servicio", () => {
    const r = run(base, { FAKE_PERMISSIONS_FAIL: "1" });
    expect(r.status).not.toBe(0);
    expect(r.calls).not.toContain("systemctl enable");
  });

  // Caso de ataque: el directorio es del usuario del servicio; un enlace no debe acabar en un chown de root.
  it("no cambia el dueño a través de un connector.json que es un enlace", () => {
    mkdirSync(join(root, "var/lib/agents-city"), { recursive: true });
    writeFileSync(join(work, "ajeno"), "{}");
    symlinkSync(join(work, "ajeno"), join(root, "var/lib/agents-city/connector.json"));
    const r = run(["--url", "https://vps-demo.example"]);
    expect(r.status, r.out).toBe(0);
    expect(r.calls).not.toContain("chown -h");
  });
});
