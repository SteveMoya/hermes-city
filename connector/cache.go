package main

// cache.clean: libera la caché de paquetes del gestor presente. No acepta argumentos ni rutas: cada
// gestor tiene UNA orden fija en `cacheTargets`, la misma lista cerrada de siempre. Lo que se libera
// se MIDE antes y después con `du`; si no se puede medir, se dice, no se estima.

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// cacheCleanTimeout deja margen sobre el corte del Worker (ACTION_TIMEOUT_MS «cache.clean» = 120 s).
const cacheCleanTimeout = 110 * time.Second

// cacheTarget es la caché de un gestor y la orden cerrada que la limpia.
type cacheTarget struct {
	manager string
	path    string
	bin     string
	// args es una lista fija: nunca se construye con datos del llamador.
	args []string
}

// cacheTargets es la ÚNICA tabla que decide qué se borra. Lo que no esté aquí, no se toca.
//
// pacman usa `paccache -r -k 2` (conserva las 2 versiones más recientes de cada paquete) y no
// `pacman -Sc`: con --noconfirm ese último se lleva también la versión instalada.
var cacheTargets = map[string]cacheTarget{
	"apt":    {manager: "apt", path: "/var/cache/apt/archives", bin: "apt-get", args: []string{"clean"}},
	"dnf":    {manager: "dnf", path: "/var/cache/dnf", bin: "dnf", args: []string{"clean", "all"}},
	"pacman": {manager: "pacman", path: "/var/cache/pacman/pkg", bin: "paccache", args: []string{"-r", "-k", "2"}},
}

// cacheTargetFor elige el objetivo del gestor detectado. Segundo retorno: por qué no se puede.
func cacheTargetFor(manager string) (cacheTarget, string) {
	target, ok := cacheTargets[manager]
	if !ok {
		return cacheTarget{}, fmt.Sprintf("No hay una caché declarada para el gestor %s", manager)
	}
	return target, ""
}

// cacheSizeMiB mide el tamaño de una ruta con `du -sm`. ok=false si no se pudo medir: nunca se
// rellena con un cero que se confunda con "vacío".
func (m *ActionManager) cacheSizeMiB(ctx context.Context, path string) (int64, bool) {
	du, err := m.lookPath("du")
	if err != nil {
		return 0, false
	}
	res := m.run(ctx, du, "-sm", path)
	if res.Err != nil || res.Code != 0 {
		return 0, false
	}
	fields := strings.Fields(string(res.Stdout))
	if len(fields) == 0 {
		return 0, false
	}
	n, parseErr := strconv.ParseInt(fields[0], 10, 64)
	if parseErr != nil || n < 0 {
		return 0, false
	}
	return n, true
}

// actCacheClean limpia la caché del gestor presente y devuelve cuánto se liberó, medido.
func (m *ActionManager) actCacheClean() (string, string) {
	pm := m.packageManager()
	if pm == nil {
		return "failed", errNoPackageManager.Error()
	}
	target, problem := cacheTargetFor(*pm)
	if problem != "" {
		return "failed", problem
	}
	bin, err := m.lookPath(target.bin)
	if err != nil {
		return "failed", fmt.Sprintf("La limpieza de %s necesita %s y no está instalado", target.manager, target.bin)
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(m.root()), cacheCleanTimeout)
	defer cancel()

	before, measuredBefore := m.cacheSizeMiB(ctx, target.path)
	res := m.run(ctx, bin, target.args...)
	if res.Err != nil || res.Code != 0 {
		return "failed", helperFailure("La limpieza de caché falló", res)
	}
	after, measuredAfter := m.cacheSizeMiB(ctx, target.path)
	if !measuredBefore || !measuredAfter {
		// El borrado constó, la medición no: se reporta el hecho sin inventar el número.
		return "ok", fmt.Sprintf("Caché de %s liberada (no se pudo medir el espacio en %s)", target.manager, target.path)
	}
	freed := before - after
	if freed < 0 {
		freed = 0
	}
	return "ok", fmt.Sprintf("Caché de %s liberada: %d MiB (%d → %d MiB en %s)", target.manager, freed, before, after, target.path)
}
