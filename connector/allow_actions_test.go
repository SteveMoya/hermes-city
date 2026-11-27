package main

import "testing"

// Una reinstalación sin --allow-actions debe poder REVOCAR el permiso guardado en connector.json:
// un flag explícito manda sobre la configuración; sin flag, manda la configuración.
func TestResolveAllowActions(t *testing.T) {
	cases := []struct {
		name         string
		flagSet      bool
		flagValue    bool
		configStored bool
		want         bool
	}{
		{"sin flag y config false", false, false, false, false},
		{"sin flag y config true", false, false, true, true},
		{"flag true explícito", true, true, false, true},
		{"flag false explícito anula config true", true, false, true, false},
		{"flag true explícito con config true", true, true, true, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := resolveAllowActions(tc.flagSet, tc.flagValue, tc.configStored); got != tc.want {
				t.Fatalf("resolveAllowActions(%v, %v, %v) = %v, quería %v", tc.flagSet, tc.flagValue, tc.configStored, got, tc.want)
			}
		})
	}
}
