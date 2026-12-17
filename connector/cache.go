package main

// cache.clean: libera la caché de paquetes del gestor presente. No acepta argumentos ni rutas: el
// subcomando CERRADO `clean-cache` del helper root decide la única ruta que se toca y reporta lo
// liberado, medido antes y después.
//
// Va por el helper y no por `run` directo a propósito: borrar bajo /var/cache requiere root y el
// connector corre SIN privilegios (lo mismo que install-clamav y self-update). El helper valida otra
// vez por su cuenta y no recibe nada del llamador.

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// cacheCleanTimeout deja margen sobre el corte del Worker (ACTION_TIMEOUT_MS «cache.clean» = 120 s).
const cacheCleanTimeout = 110 * time.Second

// cacheReport es la línea que imprime el helper: `manager=… cache=… before=… after=… freed=…`.
// `freed` viene vacío cuando no se pudo medir: nunca se rellena con un cero que se confunda con
// "no se liberó nada".
type cacheReport struct {
	manager string
	cache   string
	freed   string
}

func parseCacheReport(stdout []byte) cacheReport {
	var out cacheReport
	for _, field := range strings.Fields(string(stdout)) {
		switch {
		case strings.HasPrefix(field, "manager="):
			out.manager = strings.TrimPrefix(field, "manager=")
		case strings.HasPrefix(field, "cache="):
			out.cache = strings.TrimPrefix(field, "cache=")
		case strings.HasPrefix(field, "freed="):
			out.freed = strings.TrimPrefix(field, "freed=")
		}
	}
	return out
}

// actCacheClean limpia la caché del gestor presente y devuelve cuánto se liberó, medido por el helper.
func (m *ActionManager) actCacheClean() (string, string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(m.root()), cacheCleanTimeout)
	defer cancel()
	res, problem := m.runHelper(ctx, "clean-cache")
	if problem != "" {
		return "failed", problem
	}
	if res.Err != nil || res.Code != 0 {
		if sudoNeedsPassword(res) {
			return "failed", "La regla de sudoers de este servidor no permite clean-cache (instalación anterior): reinstala el connector con el instalador actual para habilitar la limpieza de caché"
		}
		return "failed", helperFailure("La limpieza de caché falló", res)
	}
	report := parseCacheReport(res.Stdout)
	switch {
	case report.manager == "":
		// Helper antiguo o salida inesperada: el borrado constó, pero no se afirma qué ni cuánto.
		return "ok", "Caché de paquetes liberada (el helper no reportó el detalle)"
	case report.freed == "":
		// El borrado constó, la medición no: se dice en vez de inventar el número.
		return "ok", fmt.Sprintf("Caché de %s liberada (no se pudo medir el espacio en %s)", report.manager, report.cache)
	default:
		return "ok", fmt.Sprintf("Caché de %s liberada: %s MiB (%s)", report.manager, report.freed, report.cache)
	}
}

// sudoNeedsPassword detecta que `sudo -n` rechazó el helper por falta de regla NOPASSWD (sudo clásico
// dice «a password is required»; sudo-rs, «interactive authentication is required»).
func sudoNeedsPassword(res cmdResult) bool {
	out := string(res.Stderr)
	return strings.Contains(out, "a password is required") || strings.Contains(out, "interactive authentication is required")
}
