// Genera el valor de ADMIN_PASSWORD_HASH (PBKDF2-SHA256, WebCrypto) para el login de administrador.
// Uso (Node ≥ 22.18, con type stripping):  pnpm worker:hash-password
//   - En una terminal pide la contraseña SIN eco; también acepta stdin (echo -n 'clave' | pnpm worker:hash-password).
//   - La contraseña NUNCA va por argumentos (quedaría en el historial y en `ps`).
//   - Imprime SOLO el hash por stdout: pbkdf2-sha256$<iteraciones>$<sal b64>$<hash b64>
// Luego: wrangler secret put ADMIN_PASSWORD_HASH --config worker/wrangler.toml (producción)
//        o ADMIN_PASSWORD_HASH=… en worker/.dev.vars (local, ignorado por git).
// 100 000 iteraciones: el máximo que admite workerd (Cloudflare Workers) en crypto.subtle.deriveBits.
import { hashPassword, MIN_PASSWORD_LENGTH, MIN_PBKDF2_ITERATIONS } from "../src/session.ts";

// Sin @types/node en el Worker: solo lo que usa este script.
declare const process: {
  stdin: NodeJS_ReadStream;
  stdout: { write(text: string): void };
  stderr: { write(text: string): void };
  exit(code: number): never;
};
interface NodeJS_ReadStream {
  isTTY?: boolean;
  setRawMode?(raw: boolean): void;
  setEncoding(encoding: string): void;
  resume(): void;
  pause(): void;
  on(event: "data", listener: (chunk: string) => void): void;
  on(event: "end", listener: () => void): void;
  removeAllListeners(event: string): void;
}

function readSecretFromTty(stdin: NodeJS_ReadStream): Promise<string> {
  return new Promise((resolve) => {
    let value = "";
    process.stderr.write("Contraseña de administrador (no se muestra): ");
    stdin.setRawMode?.(true);
    stdin.setEncoding("utf8");
    stdin.resume();
    stdin.on("data", (chunk) => {
      for (const char of chunk) {
        if (char === "\u0003") {
          process.stderr.write("\n");
          process.exit(130);
        }
        if (char === "\r" || char === "\n") {
          stdin.setRawMode?.(false);
          stdin.pause();
          stdin.removeAllListeners("data");
          process.stderr.write("\n");
          resolve(value);
          return;
        }
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else value += char;
      }
    });
  });
}

function readAllStdin(stdin: NodeJS_ReadStream): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    stdin.setEncoding("utf8");
    stdin.on("data", (chunk) => {
      data += chunk;
    });
    stdin.on("end", () => resolve(data.replace(/\r?\n$/, "")));
  });
}

const password = process.stdin.isTTY ? await readSecretFromTty(process.stdin) : await readAllStdin(process.stdin);
if (password.length < MIN_PASSWORD_LENGTH) {
  process.stderr.write(`La contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.\n`);
  process.exit(1);
}
process.stdout.write(`${await hashPassword(password, { iterations: MIN_PBKDF2_ITERATIONS })}\n`);
