package main

// connector.reinstall: pasa a permisos gestionados un servidor instalado con una versión anterior, sin
// entrar en él. Tampoco aquí hace nada el connector por sí mismo: la unidad y la regla de sudo son de
// root y las edita el helper, que se niega si el servidor se instaló con --locked.

import (
	"context"
	"strings"
	"time"
)

const (
	reinstallTimeout = 25 * time.Second
	reinstallHold    = 20 * time.Second
)

func (s *wsSession) reinstall(msg inboundMessage) {
	if !validSessionID(msg.ActionID) {
		s.log.Warn("connector.reinstall sin actionId válido; se ignora")
		return
	}
	if s.perms.managed {
		s.actions.emitResult(msg.ActionID, "rejected", "Este servidor ya se gestiona desde el panel")
		return
	}
	s.actions.startReinstall(msg.ActionID)
}

// startReinstall ocupa el turno de las acciones: el reinicio mataría una actualización a medias.
func (m *ActionManager) startReinstall(actionID string) {
	if !m.allowed() {
		m.emitResult(actionID, "rejected", "Las acciones de administración están apagadas en este servidor: reinstala a mano")
		return
	}
	if !m.acquire() {
		m.emitResult(actionID, "rejected", "Hay otra acción en curso en este servidor: espera a que termine")
		return
	}
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		ctx, cancel := context.WithTimeout(context.WithoutCancel(m.root()), reinstallTimeout)
		defer cancel()
		res, problem := m.runHelper(ctx, "self-update", "managed")
		if problem == "" && (res.Err != nil || res.Code != 0) {
			problem = helperFailure("no se pudo reinstalar", res)
		}
		if problem != "" {
			m.release()
			m.emitResult(actionID, "failed", problem)
			return
		}
		// El servicio se reinicia en unos segundos: hasta entonces no se empieza nada que quedaría a medias.
		time.AfterFunc(reinstallHold, m.release)
		m.emitResult(actionID, "ok", strings.TrimPrefix(lastLine(res.Stdout), ": "))
	}()
}
