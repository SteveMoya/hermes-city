package main

// Pruebas del canal de almacenamiento (Fase 7, S4/S5). Todo corre sobre directorios temporales
// reales; du y los binarios son de pega para no depender del host.

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// newStorageManager prepara un manager con raíces de almacenamiento y un punto de montaje medible.
func newStorageManager(t *testing.T, roots []string, write bool) *ActionManager {
	t.Helper()
	m := newTestManager(t, true)
	m.setFileAccess(roots, write)
	m.mountPoint = t.TempDir()
	return m
}

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

// storageCall ejecuta una operación de almacenamiento y devuelve el action.result.
func storageCall(t *testing.T, m *ActionManager, id, op, args string) map[string]any {
	t.Helper()
	col := newMsgCollector()
	m.attach(col.send)
	t.Cleanup(func() {
		m.wait()
		m.detach()
	})
	m.handle(action(id, "storage."+op, args))
	return col.waitFor(t, isResult(id))
}

func storageData(t *testing.T, res map[string]any, key string) map[string]any {
	t.Helper()
	data, ok := res["data"].(map[string]any)
	if !ok {
		t.Fatalf("el resultado no lleva data: %+v", res)
	}
	inner, ok := data[key].(map[string]any)
	if !ok {
		t.Fatalf("data sin la clave %q: %+v", key, data)
	}
	return inner
}

func TestStorageWithoutAllowFilesSaysSo(t *testing.T) {
	m := newStorageManager(t, nil, false)
	cases := []struct{ op, args string }{
		{"audit", "{}"},
		{"list", `{"path":"/tmp"}`},
		{"read", `{"path":"/tmp/x"}`},
		{"text", `{"path":"/tmp/x"}`},
		{"write", `{"path":"/tmp/x","base64":"eA=="}`},
	}
	for _, tc := range cases {
		res := storageCall(t, m, "nr-"+tc.op, tc.op, tc.args)
		if res["status"] != "rejected" || !strings.Contains(res["summary"].(string), "--allow-files") {
			t.Fatalf("%s: %+v", tc.op, res)
		}
	}
}

func TestStorageUnknownOpIsRejected(t *testing.T) {
	m := newStorageManager(t, []string{t.TempDir()}, true)
	res := storageCall(t, m, "unk-1", "delete", `{"path":"/tmp/x"}`)
	if res["status"] != "rejected" {
		t.Fatalf("%+v", res)
	}
}

func TestStorageValidateRejectsMalformedArgs(t *testing.T) {
	root := t.TempDir()
	m := newStorageManager(t, []string{root}, true)
	cases := []struct{ name, op, args string }{
		{"audit con path", "audit", `{"path":"/tmp"}`},
		{"audit con backup", "audit", `{"backup":true}`},
		{"list sin path", "list", `{}`},
		{"list con base64", "list", `{"path":"` + root + `","base64":"eA=="}`},
		{"read con campo desconocido", "read", `{"path":"` + root + `","extra":1}`},
		{"text con path no textual", "text", `{"path":123}`},
		{"write sin base64", "write", `{"path":"` + filepath.Join(root, "x") + `"}`},
		{"write sin path", "write", `{"path":null,"base64":"eA=="}`},
	}
	for i, tc := range cases {
		res := storageCall(t, m, "val-"+strconv.Itoa(i), tc.op, tc.args)
		if res["status"] != "rejected" {
			t.Fatalf("%s: %+v", tc.name, res)
		}
	}
}

func TestStorageAcceptsFullStorageRequestAsArgs(t *testing.T) {
	// El Worker puede reenviar la StorageRequest entera ({op, path}): el nombre de la acción manda.
	root := t.TempDir()
	mustWrite(t, filepath.Join(root, "a.txt"), "aa")
	m := newStorageManager(t, []string{root}, true)
	res := storageCall(t, m, "full-1", "list", `{"op":"list","path":"`+root+`"}`)
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	res = storageCall(t, m, "full-2", "write", `{"op":"write","path":"`+filepath.Join(root, "b.txt")+`","base64":"`+b64("bb")+`","backup":false}`)
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
}

func TestStorageListOrdersDirsFirstAndDescribesEntries(t *testing.T) {
	root := t.TempDir()
	for _, dir := range []string{"zeta", "alpha"} {
		if err := os.MkdirAll(filepath.Join(root, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	mustWrite(t, filepath.Join(root, "b.txt"), "bbbb")
	mustWrite(t, filepath.Join(root, "a.txt"), "aa")
	m := newStorageManager(t, []string{root}, false)

	res := storageCall(t, m, "l-1", "list", `{"path":"`+root+`"}`)
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	listing := storageData(t, res, "listing")
	if listing["path"] != root || listing["parent"] != nil || listing["measuredAt"] == nil {
		t.Fatalf("listing: %+v", listing)
	}
	entries, _ := listing["entries"].([]any)
	var names []string
	for _, e := range entries {
		names = append(names, e.(map[string]any)["name"].(string))
	}
	if strings.Join(names, ",") != "alpha,zeta,a.txt,b.txt" {
		t.Fatalf("orden: %v", names)
	}
	first := entries[0].(map[string]any)
	if first["dir"] != true || first["sizeBytes"] != nil || first["path"] != filepath.Join(root, "alpha") || first["modifiedAt"] == nil {
		t.Fatalf("directorio: %+v", first)
	}
	file := entries[2].(map[string]any)
	if file["dir"] != false || file["sizeBytes"] != float64(2) || file["path"] != filepath.Join(root, "a.txt") {
		t.Fatalf("fichero: %+v", file)
	}

	// Un subdirectorio ya tiene padre.
	res = storageCall(t, m, "l-2", "list", `{"path":"`+filepath.Join(root, "alpha")+`"}`)
	if parent := storageData(t, res, "listing")["parent"]; parent != root {
		t.Fatalf("parent: %v", parent)
	}
}

func TestStorageListRejectsPathsOutsideRoots(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	mustWrite(t, filepath.Join(outside, "secreto.txt"), "x")
	link := filepath.Join(root, "escape")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("sin enlaces simbólicos: %v", err)
	}
	m := newStorageManager(t, []string{root}, true)
	cases := []struct{ name, op, args, want string }{
		{"fuera", "list", `{"path":"/etc"}`, "fuera"},
		{"con puntos suspensivos", "list", `{"path":"` + root + `/../.."}`, "no válida"},
		{"relativa", "list", `{"path":"relative"}`, "no válida"},
		{"vacía", "list", `{"path":""}`, "no válida"},
		{"lectura fuera", "read", `{"path":"` + filepath.Join(outside, "secreto.txt") + `"}`, "fuera"},
		{"texto fuera", "text", `{"path":"` + filepath.Join(outside, "secreto.txt") + `"}`, "fuera"},
		{"escritura fuera", "write", `{"path":"` + filepath.Join(outside, "nuevo.txt") + `","base64":"eA=="}`, "fuera"},
		{"enlace que escapa", "read", `{"path":"` + filepath.Join(link, "secreto.txt") + `"}`, "fuera"},
		{"prefijo falso", "list", `{"path":"` + root + `x"}`, "fuera"},
	}
	for i, tc := range cases {
		res := storageCall(t, m, "esc-"+strconv.Itoa(i), tc.op, tc.args)
		if res["status"] != "rejected" || !strings.Contains(res["summary"].(string), tc.want) {
			t.Fatalf("%s: %+v", tc.name, res)
		}
	}
	if _, err := os.Stat(filepath.Join(outside, "nuevo.txt")); err == nil {
		t.Fatal("se escribió fuera de las raíces")
	}
}

func TestStorageReadLimits(t *testing.T) {
	root := t.TempDir()
	big := filepath.Join(root, "grande.bin")
	if err := os.WriteFile(big, make([]byte, storageMaxReadBytes+1), 0o644); err != nil {
		t.Fatal(err)
	}
	small := filepath.Join(root, "pequeno.txt")
	mustWrite(t, small, "hola")
	m := newStorageManager(t, []string{root}, false)

	res := storageCall(t, m, "r-1", "read", `{"path":"`+big+`"}`)
	if res["status"] != "rejected" || !strings.Contains(res["summary"].(string), "4 MiB") {
		t.Fatalf("demasiado grande: %+v", res)
	}
	res = storageCall(t, m, "r-2", "read", `{"path":"`+small+`"}`)
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	file := storageData(t, res, "file")
	if file["base64"] != b64("hola") || file["sizeBytes"] != float64(4) || file["path"] != small {
		t.Fatalf("descarga: %+v", file)
	}
	// Un directorio no se descarga.
	if res := storageCall(t, m, "r-3", "read", `{"path":"`+root+`"}`); res["status"] != "rejected" {
		t.Fatalf("%+v", res)
	}
}

func TestStorageTextRejectsBinariesAndBigFiles(t *testing.T) {
	root := t.TempDir()
	note := filepath.Join(root, "nota.txt")
	mustWrite(t, note, "línea uno\n")
	binary := filepath.Join(root, "bin.dat")
	if err := os.WriteFile(binary, []byte("abc\x00def"), 0o644); err != nil {
		t.Fatal(err)
	}
	tooBig := filepath.Join(root, "grande.txt")
	if err := os.WriteFile(tooBig, make([]byte, storageMaxTextBytes+1), 0o644); err != nil {
		t.Fatal(err)
	}
	m := newStorageManager(t, []string{root}, false)

	res := storageCall(t, m, "t-1", "text", `{"path":"`+note+`"}`)
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	text := storageData(t, res, "text")
	if text["text"] != "línea uno\n" || text["binary"] != false || text["sizeBytes"] != float64(len("línea uno\n")) || text["modifiedAt"] == nil {
		t.Fatalf("texto: %+v", text)
	}

	res = storageCall(t, m, "t-2", "text", `{"path":"`+binary+`"}`)
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	text = storageData(t, res, "text")
	if text["binary"] != true || text["text"] != "" {
		t.Fatalf("binario: %+v", text)
	}

	res = storageCall(t, m, "t-3", "text", `{"path":"`+tooBig+`"}`)
	if res["status"] != "rejected" || !strings.Contains(res["summary"].(string), "256 KiB") {
		t.Fatalf("demasiado grande: %+v", res)
	}
}

func TestStorageWriteRequiresAllowFilesWrite(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "config.txt")
	m := newStorageManager(t, []string{root}, false)
	res := storageCall(t, m, "w-1", "write", `{"path":"`+target+`","base64":"`+b64("nuevo")+`"}`)
	if res["status"] != "rejected" || !strings.Contains(res["summary"].(string), "--allow-files-write") {
		t.Fatalf("%+v", res)
	}
	if _, err := os.Stat(target); err == nil {
		t.Fatal("no debía escribir sin --allow-files-write")
	}
}

func TestStorageWriteCreatesTimestampedBackupAndKeepsMode(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "nginx.conf")
	mustWrite(t, target, "viejo\n")
	if err := os.Chmod(target, 0o640); err != nil {
		t.Fatal(err)
	}
	m := newStorageManager(t, []string{root}, true)
	m.now = func() time.Time { return time.Date(2026, 12, 6, 13, 14, 15, 0, time.UTC) }

	res := storageCall(t, m, "w-2", "write", `{"path":"`+target+`","base64":"`+b64("nuevo\n")+`","backup":true}`)
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	written := storageData(t, res, "written")
	backup := target + ".bak-20261206131415"
	if written["path"] != target || written["bytesWritten"] != float64(len("nuevo\n")) || written["backupPath"] != backup || written["writtenAt"] == nil {
		t.Fatalf("escrito: %+v", written)
	}
	if body, err := os.ReadFile(target); err != nil || string(body) != "nuevo\n" {
		t.Fatalf("contenido nuevo: %q %v", body, err)
	}
	if body, err := os.ReadFile(backup); err != nil || string(body) != "viejo\n" {
		t.Fatalf("copia: %q %v", body, err)
	}
	info, err := os.Stat(target)
	if err != nil || info.Mode().Perm() != 0o640 {
		t.Fatalf("permisos tras escribir: %v %v", info.Mode().Perm(), err)
	}
	// La escritura es atómica: no quedan temporales en el directorio.
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".agents-city-") {
			t.Fatalf("quedó un temporal: %s", e.Name())
		}
	}
}

func TestStorageWriteWithoutBackupLeavesNoCopy(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "nuevo.txt")
	m := newStorageManager(t, []string{root}, true)
	res := storageCall(t, m, "w-3", "write", `{"path":"`+target+`","base64":"`+b64("datos")+`"}`)
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	if written := storageData(t, res, "written"); written["backupPath"] != nil {
		t.Fatalf("sin backup no hay copia: %+v", written)
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.Contains(e.Name(), ".bak-") {
			t.Fatalf("copia inesperada: %s", e.Name())
		}
	}
	if body, err := os.ReadFile(target); err != nil || string(body) != "datos" {
		t.Fatalf("%q %v", body, err)
	}
}

func TestStorageWriteRejectsInvalidPayloads(t *testing.T) {
	root := t.TempDir()
	m := newStorageManager(t, []string{root}, true)
	target := filepath.Join(root, "x.txt")
	cases := []struct{ name, args string }{
		{"base64 inválido", `{"path":"` + target + `","base64":"no-es-base64!"}`},
		{"demasiado grande", `{"path":"` + target + `","base64":"` + strings.Repeat("A", (storageMaxWriteBytes/3+2)*4) + `"}`},
	}
	for i, tc := range cases {
		res := storageCall(t, m, "wv-"+strconv.Itoa(i), "write", tc.args)
		if res["status"] != "rejected" {
			t.Fatalf("%s: %+v", tc.name, res)
		}
	}
	if _, err := os.Stat(target); err == nil {
		t.Fatal("un contenido inválido no debe crear el fichero")
	}
	// El directorio de destino inexistente no se crea «por si acaso».
	res := storageCall(t, m, "wv-3", "write", `{"path":"`+filepath.Join(root, "no", "existe.txt")+`","base64":"`+b64("x")+`"}`)
	if res["status"] != "failed" || !strings.Contains(res["summary"].(string), "directorio") {
		t.Fatalf("%+v", res)
	}
}

func TestStorageWriteDoesNotFollowEscapeSymlink(t *testing.T) {
	root := t.TempDir()
	outside := filepath.Join(t.TempDir(), "objetivo.txt")
	mustWrite(t, outside, "original")
	link := filepath.Join(root, "enlace")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("sin enlaces simbólicos: %v", err)
	}
	m := newStorageManager(t, []string{root}, true)
	res := storageCall(t, m, "w-4", "write", `{"path":"`+link+`","base64":"`+b64("malicioso")+`"}`)
	if res["status"] != "rejected" {
		t.Fatalf("%+v", res)
	}
	if body, err := os.ReadFile(outside); err != nil || string(body) != "original" {
		t.Fatalf("el enlace escribió fuera: %q %v", body, err)
	}
}

func TestStorageWriteDoesNotEscapeThroughSymlinkedDirectory(t *testing.T) {
	// Un fichero NUEVO bajo un directorio enlazado fuera de la raíz: el fichero no existe todavía, así
	// que EvalSymlinks de la ruta completa falla y hay que validar el directorio real.
	root := t.TempDir()
	outsideDir := t.TempDir()
	link := filepath.Join(root, "salida")
	if err := os.Symlink(outsideDir, link); err != nil {
		t.Skipf("sin enlaces simbólicos: %v", err)
	}
	m := newStorageManager(t, []string{root}, true)
	target := filepath.Join(link, "nuevo.conf")
	res := storageCall(t, m, "w-5", "write", `{"path":"`+target+`","base64":"`+b64("malicioso")+`"}`)
	if res["status"] != "rejected" {
		t.Fatalf("%+v", res)
	}
	if _, err := os.Stat(filepath.Join(outsideDir, "nuevo.conf")); err == nil {
		t.Fatal("la escritura siguió el enlace y salió de las raíces")
	}
}

func TestStorageAuditMeasuresUsageDirsAndFiles(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, filepath.Join(root, "grande.bin"), strings.Repeat("x", 4096))
	mustWrite(t, filepath.Join(root, "pequeno.bin"), "x")
	sub := filepath.Join(root, "sub")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(sub, "mediano.bin"), strings.Repeat("y", 2048))

	m := newStorageManager(t, []string{root}, false)
	runner := &fakeRunner{reply: func(name string, _ []string) cmdResult {
		if name == "du" {
			// Salida de `du -x -k -d1`: el total de la raíz (agregado) y sus hijos.
			return cmdResult{Stdout: []byte("8\t" + root + "\n4\t" + sub + "\n")}
		}
		return cmdResult{}
	}}
	m.run = runner.run
	withBinaries(m, "du")

	res := storageCall(t, m, "a-1", "audit", "{}")
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	audit := storageData(t, res, "audit")
	usage := audit["usage"].(map[string]any)
	if usage["mount"] != m.mountPoint || usage["totalBytes"].(float64) <= 0 || usage["measuredAt"] == nil {
		t.Fatalf("uso: %+v", usage)
	}
	if usage["usedBytes"].(float64)+usage["freeBytes"].(float64) != usage["totalBytes"].(float64) {
		t.Fatalf("usado + libre debe sumar el total: %+v", usage)
	}
	dirs, _ := audit["topDirs"].([]any)
	if len(dirs) != 1 || dirs[0].(map[string]any)["path"] != sub || dirs[0].(map[string]any)["bytes"] != float64(4*1024) {
		t.Fatalf("directorios: %+v", dirs)
	}
	files, _ := audit["biggestFiles"].([]any)
	if len(files) != 3 {
		t.Fatalf("ficheros: %+v", files)
	}
	if files[0].(map[string]any)["name"] != "grande.bin" || files[1].(map[string]any)["name"] != "mediano.bin" || files[2].(map[string]any)["name"] != "pequeno.bin" {
		t.Fatalf("orden por tamaño: %+v", files)
	}
	if files[0].(map[string]any)["sizeBytes"] != float64(4096) || files[0].(map[string]any)["dir"] != false {
		t.Fatalf("fichero mayor: %+v", files[0])
	}
	roots, _ := audit["roots"].([]any)
	if len(roots) != 1 || roots[0] != root || audit["measuredAt"] == nil {
		t.Fatalf("raíces: %+v", audit)
	}
	call := runner.called()[0]
	if call.Name != "du" || !containsArg(call.Args, "-x") || call.Args[len(call.Args)-1] != root {
		t.Fatalf("du con argumentos inesperados: %+v", call)
	}
}

func TestStorageAuditWithoutDuStillReportsUsage(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, filepath.Join(root, "a.txt"), "x")
	m := newStorageManager(t, []string{root}, false)
	withBinaries(m) // sin du instalado
	res := storageCall(t, m, "a-2", "audit", "{}")
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	audit := storageData(t, res, "audit")
	if dirs, ok := audit["topDirs"].([]any); !ok || len(dirs) != 0 {
		t.Fatalf("sin du no se inventan directorios: %+v", audit["topDirs"])
	}
	if files, _ := audit["biggestFiles"].([]any); len(files) != 1 {
		t.Fatalf("ficheros: %+v", audit["biggestFiles"])
	}
}

func containsArg(args []string, want string) bool {
	for _, a := range args {
		if a == want {
			return true
		}
	}
	return false
}
