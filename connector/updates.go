package main

// updates.check / updates.apply. «Nada de métricas inventadas»: el conteo sale del gestor de
// paquetes real; si no se distinguen las actualizaciones de seguridad, securityCount es null.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
)

// Formas de src/lib/admin-protocol.ts.
type PendingUpdate struct {
	Name string  `json:"name"`
	From *string `json:"from"`
	To   string  `json:"to"`
}

type UpdatesState struct {
	Manager        string          `json:"manager"`
	Pending        []PendingUpdate `json:"pending"`
	Count          int             `json:"count"`
	SecurityCount  *int            `json:"securityCount"`
	RebootRequired bool            `json:"rebootRequired"`
	MeasuredAt     string          `json:"measuredAt"`
}

// Inst nombre [versión actual] (versión nueva origen [arch]) — sin [actual] si es paquete nuevo.
var aptInstPattern = regexp.MustCompile(`^Inst (\S+)(?: \[([^\]]+)\])? \((\S+) ([^)]*)\)`)

// parseAptSimulate lee la salida de `apt-get -s dist-upgrade`. Devuelve las pendientes y cuántas
// vienen de un origen de seguridad (*-security).
func parseAptSimulate(out string) ([]PendingUpdate, int) {
	var pending []PendingUpdate
	security := 0
	for _, line := range strings.Split(out, "\n") {
		m := aptInstPattern.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		u := PendingUpdate{Name: truncateRunes(m[1], 100), To: truncateRunes(m[3], 100)}
		if m[2] != "" {
			from := truncateRunes(m[2], 100)
			u.From = &from
		}
		if strings.Contains(strings.ToLower(m[4]), "security") {
			security++
		}
		pending = append(pending, u)
	}
	return pending, security
}

// parseDnfCheckUpdate: líneas «nombre.arch  versión  repo» hasta «Obsoleting Packages».
func parseDnfCheckUpdate(out string) []PendingUpdate {
	var pending []PendingUpdate
	for _, line := range strings.Split(out, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "Obsoleting") {
			break
		}
		f := strings.Fields(line)
		if len(f) != 3 || !strings.Contains(f[0], ".") {
			continue
		}
		name := f[0][:strings.LastIndex(f[0], ".")]
		pending = append(pending, PendingUpdate{Name: truncateRunes(name, 100), To: truncateRunes(f[1], 100)})
	}
	return pending
}

// parsePacmanUpdates: «nombre viejo -> nuevo» (checkupdates y pacman -Qu).
func parsePacmanUpdates(out string) []PendingUpdate {
	var pending []PendingUpdate
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) != 4 || f[2] != "->" {
			continue
		}
		from := truncateRunes(f[1], 100)
		pending = append(pending, PendingUpdate{Name: truncateRunes(f[0], 100), From: &from, To: truncateRunes(f[3], 100)})
	}
	return pending
}

var errNoPackageManager = errors.New("No se detectó un gestor de paquetes compatible (apt, dnf o pacman)")

// checkUpdates mide las actualizaciones pendientes con el gestor presente.
func (m *ActionManager) checkUpdates(ctx context.Context) (*UpdatesState, error) {
	pm := m.packageManager()
	if pm == nil {
		return nil, errNoPackageManager
	}
	var pending []PendingUpdate
	var security *int
	switch *pm {
	case "apt":
		bin, _ := m.lookPath("apt-get")
		res := m.run(ctx, bin, "-s", "dist-upgrade")
		if res.Err != nil || res.Code != 0 {
			return nil, errors.New(helperFailure("apt-get -s falló", res))
		}
		var sec int
		pending, sec = parseAptSimulate(string(res.Stdout))
		security = &sec
	case "dnf":
		bin, _ := m.lookPath("dnf")
		res := m.run(ctx, bin, "-q", "check-update")
		switch {
		case res.Err == nil && res.Code == 100:
			pending = parseDnfCheckUpdate(string(res.Stdout))
		case res.Err == nil && res.Code == 0:
		default:
			return nil, errors.New(helperFailure("dnf check-update falló", res))
		}
		if len(pending) == 0 {
			zero := 0
			security = &zero
		} else if sres := m.run(ctx, bin, "-q", "check-update", "--security"); sres.Err == nil && (sres.Code == 100 || sres.Code == 0) {
			n := 0
			if sres.Code == 100 {
				n = len(parseDnfCheckUpdate(string(sres.Stdout)))
			}
			security = &n
		}
	case "pacman":
		var res cmdResult
		okCodes := map[int]bool{0: true}
		if bin, err := m.lookPath("checkupdates"); err == nil {
			res = m.run(ctx, bin)
			okCodes[2] = true // checkupdates: 2 = sin actualizaciones
		} else {
			bin, _ := m.lookPath("pacman")
			res = m.run(ctx, bin, "-Qu")
			okCodes[1] = true // pacman -Qu: 1 = sin actualizaciones
		}
		if res.Err != nil || !okCodes[res.Code] {
			return nil, errors.New(helperFailure("La consulta de pacman falló", res))
		}
		pending = parsePacmanUpdates(string(res.Stdout))
	}
	state := &UpdatesState{Manager: *pm, Pending: pending, Count: len(pending), SecurityCount: security, MeasuredAt: m.measuredAt()}
	if state.Pending == nil {
		state.Pending = []PendingUpdate{}
	}
	if len(state.Pending) > maxPendingListed {
		state.Pending = state.Pending[:maxPendingListed]
	}
	if _, err := os.Stat(m.rebootFlagPath); err == nil {
		state.RebootRequired = true
	}
	return state, nil
}

func updatesSummary(s *UpdatesState) string {
	text := "Sin actualizaciones pendientes"
	if s.Count > 0 {
		text = fmt.Sprintf("%d actualizaciones pendientes", s.Count)
		if s.SecurityCount != nil {
			text += fmt.Sprintf(" (%d de seguridad)", *s.SecurityCount)
		}
	}
	if s.RebootRequired {
		text += " · requiere reinicio"
	}
	return text
}

func (m *ActionManager) actUpdatesCheck() (string, string) {
	ctx, cancel := context.WithTimeout(m.root(), updatesCheckTimeout)
	defer cancel()
	state, err := m.checkUpdates(ctx)
	if err != nil {
		return "failed", err.Error()
	}
	m.emitState("updates", state)
	return "ok", updatesSummary(state)
}

func (m *ActionManager) actUpdatesApply() (string, string) {
	if m.packageManager() == nil {
		return "failed", errNoPackageManager.Error()
	}
	// Una actualización a medias es peor que una terminada: solo la corta su propio plazo.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(m.root()), updatesApplyTimeout)
	defer cancel()
	res, problem := m.runHelper(ctx, "updates-apply")
	if problem != "" {
		return "failed", problem
	}
	applied := res.Err == nil && res.Code == 0
	// Con éxito o sin él se vuelve a medir: el estado que ve el operador es el real.
	checkCtx, cancelCheck := context.WithTimeout(context.WithoutCancel(m.root()), updatesCheckTimeout)
	defer cancelCheck()
	state, err := m.checkUpdates(checkCtx)
	if err == nil {
		m.emitState("updates", state)
	}
	switch {
	case !applied:
		return "failed", helperFailure("La actualización falló", res)
	case err != nil:
		return "ok", "Actualizaciones aplicadas; no se pudo repetir el chequeo"
	}
	return "ok", "Actualizaciones aplicadas. " + updatesSummary(state)
}
