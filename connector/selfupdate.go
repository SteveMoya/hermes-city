package main

// connector.update: instala desde el panel la última Release firmada del connector (y del helper
// privilegiado), para no reinstalar a mano en cada servidor.
//
// El connector NO se reemplaza a sí mismo: corre sin privilegios. La descarga, la verificación de
// firma y el reemplazo los hace el helper con `self-update`, que es el único camino root.

import (
	"context"
	"time"
)

// selfUpdateTimeout: descarga de ~10 MB, verificación de firma y programación del reinicio.
const selfUpdateTimeout = 5 * time.Minute

func (m *ActionManager) actConnectorUpdate() (string, string) {
	// Sin plazo heredado: si el operador cierra el panel, la actualización termina igual.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(m.root()), selfUpdateTimeout)
	defer cancel()
	res, problem := m.runHelper(ctx, "self-update", "latest")
	if problem != "" {
		return "failed", problem
	}
	if res.Err != nil || res.Code != 0 {
		return "failed", helperFailure("no se pudo actualizar el connector", res)
	}
	summary := lastLine(res.Stdout)
	if summary == "" {
		summary = "connector actualizado; el servicio se reinicia en unos segundos"
	}
	return "ok", summary
}
