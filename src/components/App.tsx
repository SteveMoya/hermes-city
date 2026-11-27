// Raíz de la aplicación (Fase 4): decide el rol (público | admin) y la fuente de datos.
// - demo (astro dev sin Worker): admin falso, sin login, mundo simulado.
// - api: por defecto vista pública (GET /api/public/world + WS /ws/public). Con sesión de
//   administrador, mundo completo (GET /api/world + WS /ws/world). El cambio de rol no recarga la página.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { setUnauthorizedHandler } from "../lib/api-client";
import { fetchAuthState, logout } from "../lib/auth-client";
import type { AuthState } from "../lib/protocol";
import { SESSION_INVALID_MESSAGE } from "../lib/api-client";
import { createApiSource, createDemoSource, createPublicSource, resolveSourceKind } from "../lib/world-source";
import CityView from "./CityView";
import LoginDialog from "./LoginDialog";

const DEMO_AUTH: AuthState = { authenticated: true, username: "demo" };

function useSourceKind() {
  return useMemo(() => {
    const envValue: unknown = import.meta.env["PUBLIC_WORLD_SOURCE"];
    return resolveSourceKind(envValue, window.location.search);
  }, []);
}

function ApiApp() {
  // null = comprobando la sesión (solo /api/auth/me; nada de administración todavía).
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void fetchAuthState({ signal: controller.signal })
      .then(setAuth)
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  const admin = auth?.authenticated === true;

  // Sesión caducada (401 de cualquier llamada de administración o del mundo): vuelta a lo público.
  const expire = useCallback(() => {
    setAuth({ authenticated: false });
    setNotice(SESSION_INVALID_MESSAGE);
    setLoginOpen(true);
  }, []);

  useEffect(() => {
    if (!admin) return;
    return setUnauthorizedHandler(expire);
  }, [admin, expire]);

  const source = useMemo(() => {
    if (auth === null) return null;
    return admin ? createApiSource("", { onUnauthorized: expire }) : createPublicSource();
  }, [auth, admin, expire]);

  const requestLogin = useCallback((trigger: HTMLElement | null) => {
    triggerRef.current = trigger;
    setNotice(null);
    setLoginOpen(true);
  }, []);

  const onLogout = useCallback(() => {
    void logout().then(() => {
      setAuth({ authenticated: false });
      setNotice(null);
    });
  }, []);

  if (auth === null || source === null) {
    return (
      <div className="fixed inset-0 flex items-center justify-center bg-night font-mono text-ink-dim" role="status">
        <p className="text-[11px] uppercase tracking-[0.18em]">Cargando la ciudad…</p>
      </div>
    );
  }

  return (
    <>
      {/* key: al cambiar de rol se monta una escena nueva (sin recargar la página). */}
      <CityView
        key={admin ? "admin" : "public"}
        source={source}
        role={admin ? "admin" : "public"}
        auth={auth}
        onRequestLogin={requestLogin}
        onLogout={onLogout}
      />
      {loginOpen && !admin && (
        <LoginDialog
          notice={notice}
          returnFocusTo={triggerRef.current}
          onClose={() => setLoginOpen(false)}
          onSuccess={(state) => {
            setAuth(state);
            setLoginOpen(false);
            setNotice(null);
          }}
        />
      )}
    </>
  );
}

function DemoApp() {
  const source = useMemo(() => createDemoSource(), []);
  return <CityView source={source} role="admin" auth={DEMO_AUTH} demo />;
}

export default function App() {
  const kind = useSourceKind();
  return kind === "api" ? <ApiApp /> : <DemoApp />;
}
