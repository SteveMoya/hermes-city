package main

// Redacción de secretos (T10, aviso A3): los títulos de sesión, tareas y nombres de modelo
// salen de esta máquina hacia la ciudad; si contienen algo con aspecto de credencial se
// sustituye por [redactado] ANTES de cortar el texto (un secreto partido no se reconocería).
// Mismos patrones que worker/src/text-safety.ts (el Worker vuelve a aplicarlos en su borde).

import "regexp"

const redactedMark = "[redactado]"

var (
	// \b evita casar dentro de palabras ("task-runner" no es un "sk-…").
	knownSecretPatterns = []*regexp.Regexp{
		regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{16,}`),                             // OpenAI / Anthropic
		regexp.MustCompile(`\bgithub_pat_[A-Za-z0-9_]{20,}`),                      // GitHub (token fino)
		regexp.MustCompile(`\bgh[pousr]_[A-Za-z0-9]{20,}`),                        // GitHub (clásico, OAuth, app…)
		regexp.MustCompile(`\bxox[abposr]-[A-Za-z0-9-]{10,}`),                     // Slack
		regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`),                       // AWS
		regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{4,}){1,2}`), // JWT
	}
	hexRunPattern    = regexp.MustCompile(`\b[0-9a-fA-F]{32,}\b`)
	base64RunPattern = regexp.MustCompile(`[A-Za-z0-9+/_=-]{32,}`)
	upperPattern     = regexp.MustCompile(`[A-Z]`)
	lowerPattern     = regexp.MustCompile(`[a-z]`)
	digitPattern     = regexp.MustCompile(`[0-9]`)
)

// redactKnownSecrets sustituye por [redactado] las credenciales con prefijo conocido y las
// rachas hex ≥ 32. Es la que se aplica a nombres de modelo (sin la heurística base64, que
// confundiría ids largos como "deepseek-ai/DeepSeek-R1-Distill-Qwen-32B").
func redactKnownSecrets(text string) string {
	out := text
	for _, p := range knownSecretPatterns {
		out = p.ReplaceAllString(out, redactedMark)
	}
	return hexRunPattern.ReplaceAllString(out, redactedMark)
}

// redactSecrets (títulos y tareas): redactKnownSecrets + rachas base64 ≥ 32 que mezclan
// mayúsculas, minúsculas y dígitos.
func redactSecrets(text string) string {
	out := redactKnownSecrets(text)
	return base64RunPattern.ReplaceAllStringFunc(out, func(run string) string {
		if upperPattern.MatchString(run) && lowerPattern.MatchString(run) && digitPattern.MatchString(run) {
			return redactedMark
		}
		return run
	})
}
