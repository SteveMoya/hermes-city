package main

// CrowdSec (S6): instalar el motor y el bouncer de cortafuegos, leer alertas y decisiones, e inscribir
// la instancia en la CrowdSec Console. Contrato: CrowdSecState en src/lib/admin-protocol.ts.
//
// Todo lo que exige root pasa por subcomandos CERRADOS del helper (install-crowdsec, crowdsec-status,
// crowdsec-enroll). La salida de cscli se trata como NO confiable: listas acotadas, textos sin
// controles y cortados, y lo malformado se descarta; si la salida no tiene la forma esperada no se
// inventa un estado. La clave de inscripción es un secreto: va al helper por la entrada estándar
// (sudo registra la línea de órdenes) y se borra de cualquier resumen.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
	"time"
	"unicode"
)

const (
	crowdsecMaxAlerts    = 50  // CROWDSEC_MAX_ALERTS
	crowdsecMaxDecisions = 100 // CROWDSEC_MAX_DECISIONS
	// El Worker corta crowdsec.install a los 15 min y crowdsec.refresh/enroll a los 60 s.
	crowdsecInstallTimeout = 14 * time.Minute
	crowdsecQuickTimeout   = 50 * time.Second
	defaultCrowdSecDir     = "/etc/crowdsec"
	crowdsecMarker         = "@@agents-city "
)

// crowdsecEnrollKey replica CROWDSEC_ENROLL_KEY_PATTERN: nada que cscli lea como opción ni caracteres de shell.
var crowdsecEnrollKey = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{9,63}$`)

// CrowdSecAlert, CrowdSecDecision y CrowdSecState replican el contrato.
type CrowdSecAlert struct {
	ID            int64   `json:"id"`
	Scenario      string  `json:"scenario"`
	SourceIP      string  `json:"sourceIp"`
	SourceCountry *string `json:"sourceCountry"`
	CreatedAt     string  `json:"createdAt"`
	EventsCount   *int64  `json:"eventsCount"`
}

type CrowdSecDecision struct {
	ID       int64   `json:"id"`
	Value    string  `json:"value"`
	Type     string  `json:"type"`
	Scope    string  `json:"scope"`
	Duration string  `json:"duration"`
	Origin   string  `json:"origin"`
	Scenario *string `json:"scenario"`
}

type CrowdSecState struct {
	Installed  bool               `json:"installed"`
	Version    *string            `json:"version"`
	Alerts     []CrowdSecAlert    `json:"alerts"`
	Decisions  []CrowdSecDecision `json:"decisions"`
	MeasuredAt string             `json:"measuredAt"`
}

// hasCrowdSec: `cscli` en el PATH o el directorio de configuración presente.
func (m *ActionManager) hasCrowdSec() bool {
	if _, err := m.lookPath("cscli"); err == nil {
		return true
	}
	if m.crowdsecDir == "" {
		return false
	}
	info, err := os.Stat(m.crowdsecDir)
	return err == nil && info.IsDir()
}

// --- salida de cscli (formas de pkg/models de crowdsecurity/crowdsec) ---

type cscliSource struct {
	IP    string  `json:"ip"`
	Range string  `json:"range"`
	Cn    string  `json:"cn"`
	Value *string `json:"value"`
}

type cscliDecision struct {
	ID       *int64  `json:"id"`
	Duration *string `json:"duration"`
	Origin   *string `json:"origin"`
	Scenario *string `json:"scenario"`
	Scope    *string `json:"scope"`
	Type     *string `json:"type"`
	Value    *string `json:"value"`
}

type cscliAlert struct {
	ID          *int64          `json:"id"`
	Scenario    *string         `json:"scenario"`
	CreatedAt   string          `json:"created_at"`
	EventsCount *int64          `json:"events_count"`
	Source      *cscliSource    `json:"source"`
	Decisions   json.RawMessage `json:"decisions"`
}

// cleanCrowdText quita controles (también ESC y C1), colapsa espacios y corta a max runas. Los
// secretos con prefijo conocido se redactan ANTES de cortar.
func cleanCrowdText(s string, max int) string {
	var b strings.Builder
	space := false
	for _, r := range redactKnownSecrets(s) {
		if unicode.IsSpace(r) {
			space = true
			continue
		}
		// Controles (ESC, BEL, C1…) y marcas invisibles o bidi: fuera, sin dejar hueco.
		if unicode.IsControl(r) || r == '\u200b' || r == '\ufeff' || (r >= '\u202a' && r <= '\u202e') || (r >= '\u2066' && r <= '\u2069') {
			continue
		}
		if space && b.Len() > 0 {
			b.WriteByte(' ')
		}
		space = false
		b.WriteRune(r)
	}
	return truncateRunes(b.String(), max)
}

func strp(s string) *string { return &s }

func optText(p *string, max int) *string {
	if p == nil {
		return nil
	}
	if s := cleanCrowdText(*p, max); s != "" {
		return &s
	}
	return nil
}

func crowdDeref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// splitCrowdSecSections separa la salida de `crowdsec-status` por sus marcas, que deben llegar
// completas y en orden. Una marca no puede aparecer dentro del JSON: ninguna línea de JSON empieza por «@».
func splitCrowdSecSections(out []byte) (map[string][]byte, error) {
	order := []string{"version", "alerts", "decisions", "end"}
	sections := map[string][]byte{}
	current := ""
	next := 0
	var buf bytes.Buffer
	for _, line := range bytes.SplitAfter(out, []byte("\n")) {
		trimmed := bytes.TrimRight(line, "\r\n")
		if bytes.HasPrefix(trimmed, []byte(crowdsecMarker)) {
			name := string(bytes.TrimPrefix(trimmed, []byte(crowdsecMarker)))
			if next >= len(order) || name != order[next] {
				return nil, errors.New("marcas fuera de orden")
			}
			if current != "" {
				sections[current] = append([]byte(nil), buf.Bytes()...)
			}
			buf.Reset()
			current = name
			next++
			continue
		}
		if current == "" {
			if len(bytes.TrimSpace(line)) > 0 {
				return nil, errors.New("salida antes de la primera marca")
			}
			continue
		}
		buf.Write(line)
	}
	if next != len(order) {
		return nil, errors.New("salida incompleta")
	}
	return sections, nil
}

func decodeAlerts(raw []byte) ([]cscliAlert, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, nil
	}
	if trimmed[0] != '[' {
		return nil, errors.New("se esperaba una lista")
	}
	// Elemento a elemento: uno con forma inválida (p. ej. una cadena) se descarta y el resto sigue.
	var items []json.RawMessage
	if err := json.Unmarshal(trimmed, &items); err != nil {
		return nil, err
	}
	alerts := make([]cscliAlert, 0, len(items))
	for _, item := range items {
		var a cscliAlert
		if json.Unmarshal(item, &a) == nil && bytes.HasPrefix(bytes.TrimSpace(item), []byte("{")) {
			alerts = append(alerts, a)
		}
	}
	return alerts, nil
}

func crowdIsoTime(s string) (string, bool) {
	t, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(s))
	if err != nil {
		return "", false
	}
	return t.UTC().Format("2006-01-02T15:04:05.000Z"), true
}

func toAlert(a cscliAlert) (CrowdSecAlert, bool) {
	if a.ID == nil || *a.ID < 0 || a.Source == nil {
		return CrowdSecAlert{}, false
	}
	created, ok := crowdIsoTime(a.CreatedAt)
	scenario := cleanCrowdText(crowdDeref(a.Scenario), 128)
	source := a.Source.IP
	if source == "" {
		source = a.Source.Range
	}
	if source == "" {
		source = crowdDeref(a.Source.Value)
	}
	ip := cleanCrowdText(source, 64)
	if !ok || scenario == "" || ip == "" {
		return CrowdSecAlert{}, false
	}
	out := CrowdSecAlert{ID: *a.ID, Scenario: scenario, SourceIP: ip, SourceCountry: optText(&a.Source.Cn, 8), CreatedAt: created}
	if a.EventsCount != nil && *a.EventsCount >= 0 {
		n := *a.EventsCount
		out.EventsCount = &n
	}
	return out, true
}

func toDecision(d cscliDecision) (CrowdSecDecision, bool) {
	if d.ID == nil || *d.ID < 0 {
		return CrowdSecDecision{}, false
	}
	out := CrowdSecDecision{
		ID:       *d.ID,
		Value:    cleanCrowdText(crowdDeref(d.Value), 64),
		Type:     cleanCrowdText(crowdDeref(d.Type), 32),
		Scope:    cleanCrowdText(crowdDeref(d.Scope), 32),
		Duration: cleanCrowdText(crowdDeref(d.Duration), 32),
		Origin:   cleanCrowdText(crowdDeref(d.Origin), 32),
		Scenario: optText(d.Scenario, 128),
	}
	if out.Value == "" || out.Type == "" || out.Scope == "" || out.Duration == "" || out.Origin == "" {
		return CrowdSecDecision{}, false
	}
	return out, true
}

// parseCrowdSecStatus convierte la salida del helper `crowdsec-status` en el estado del contrato.
func parseCrowdSecStatus(out []byte, now time.Time) (CrowdSecState, error) {
	sections, err := splitCrowdSecSections(out)
	if err != nil {
		return CrowdSecState{}, err
	}
	state := CrowdSecState{Installed: true, Alerts: []CrowdSecAlert{}, Decisions: []CrowdSecDecision{}, MeasuredAt: now.UTC().Format("2006-01-02T15:04:05.000Z")}
	for _, line := range strings.Split(string(sections["version"]), "\n") {
		if rest, ok := strings.CutPrefix(strings.TrimSpace(line), "version:"); ok {
			if v := cleanCrowdText(rest, 64); v != "" {
				state.Version = strp(v)
			}
			break
		}
	}
	alerts, err := decodeAlerts(sections["alerts"])
	if err != nil {
		return CrowdSecState{}, fmt.Errorf("alertas: %w", err)
	}
	for _, a := range alerts {
		if len(state.Alerts) >= crowdsecMaxAlerts {
			break
		}
		if alert, ok := toAlert(a); ok {
			state.Alerts = append(state.Alerts, alert)
		}
	}
	// `cscli decisions list -o json` devuelve ALERTAS con sus decisiones dentro.
	withDecisions, err := decodeAlerts(sections["decisions"])
	if err != nil {
		return CrowdSecState{}, fmt.Errorf("decisiones: %w", err)
	}
	for _, a := range withDecisions {
		var list []json.RawMessage
		if json.Unmarshal(a.Decisions, &list) != nil {
			continue
		}
		for _, raw := range list {
			if len(state.Decisions) >= crowdsecMaxDecisions {
				break
			}
			var d cscliDecision
			if json.Unmarshal(raw, &d) != nil {
				continue
			}
			if decision, ok := toDecision(d); ok {
				state.Decisions = append(state.Decisions, decision)
			}
		}
	}
	return state, nil
}

// --- acciones ---

// actCrowdSecInstall instala el motor y el bouncer con el subcomando CERRADO `install-crowdsec` (repositorio
// oficial firmado; la huella de la clave la comprueba el helper). Tras el éxito reanuncia las capacidades
// y emite el primer estado.
func (m *ActionManager) actCrowdSecInstall() (string, string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(m.root()), crowdsecInstallTimeout)
	defer cancel()
	res, problem := m.runHelper(ctx, "install-crowdsec")
	if problem != "" {
		return "failed", problem
	}
	if res.Err != nil || res.Code != 0 {
		return "failed", helperFailure("La instalación de CrowdSec falló", res)
	}
	m.emitCapabilities()
	if !m.hasCrowdSec() {
		return "failed", "El helper terminó pero cscli no está disponible"
	}
	if status, summary := m.actCrowdSecRefresh(); status != "ok" {
		return "ok", "CrowdSec instalado; no se pudieron leer las alertas todavía (" + summary + ")"
	}
	return "ok", "CrowdSec instalado" + lastLine(res.Stdout)
}

// actCrowdSecRefresh lee versión, alertas (≤ 50) y decisiones (≤ 100) con `crowdsec-status` y las emite como estado.
func (m *ActionManager) actCrowdSecRefresh() (string, string) {
	if !m.hasCrowdSec() {
		m.emitState("crowdsec", CrowdSecState{Installed: false, Alerts: []CrowdSecAlert{}, Decisions: []CrowdSecDecision{}, MeasuredAt: m.measuredAt()})
		return "failed", "CrowdSec no está instalado en este servidor"
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(m.root()), crowdsecQuickTimeout)
	defer cancel()
	res, problem := m.runHelper(ctx, "crowdsec-status")
	if problem != "" {
		return "failed", problem
	}
	if res.Err != nil || res.Code != 0 {
		return "failed", helperFailure("No se pudo leer CrowdSec", res)
	}
	state, err := parseCrowdSecStatus(res.Stdout, m.now())
	if err != nil {
		m.log.Warn("salida de crowdsec-status no válida", "motivo", err.Error())
		return "failed", "La salida de cscli no tiene la forma esperada"
	}
	m.emitState("crowdsec", state)
	return "ok", fmt.Sprintf("CrowdSec: %d %s, %d %s", len(state.Alerts), plural(len(state.Alerts), "alerta", "alertas"), len(state.Decisions), plural(len(state.Decisions), "decisión activa", "decisiones activas"))
}

func plural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

// actCrowdSecEnroll inscribe la instancia en la Console con `crowdsec-enroll`; la clave va por stdin.
func (m *ActionManager) actCrowdSecEnroll(key string) (string, string) {
	if !m.hasCrowdSec() {
		return "failed", "CrowdSec no está instalado en este servidor"
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(m.root()), crowdsecQuickTimeout)
	defer cancel()
	res, problem := m.runHelperInput(ctx, []byte(key+"\n"), "crowdsec-enroll")
	scrub := func(s string) string { return strings.ReplaceAll(s, key, "[redactado]") }
	if problem != "" {
		return "failed", scrub(problem)
	}
	if res.Err != nil || res.Code != 0 {
		return "failed", scrub(helperFailure("La inscripción en la CrowdSec Console falló", res))
	}
	return "ok", "Instancia inscrita: acéptala en la CrowdSec Console (app.crowdsec.net)"
}
