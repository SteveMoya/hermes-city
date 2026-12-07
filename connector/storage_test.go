package main

// Pruebas del canal de almacenamiento (Fase 7, S4/S5). Todo corre sobre directorios temporales
// reales; du y los binarios son de pega para no depender del host.

import (
	"encoding/base64"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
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

// El panel decía «Error del servidor (502)» cuando la carpeta existía pero el usuario del servicio no
// podía leerla, o cuando la ruta ya no estaba. La causa tiene que viajar en el mensaje: sin ella, el
// administrador no puede distinguir un fallo del connector de un permiso del sistema operativo.
func TestStorageListSaysWhyItCouldNotRead(t *testing.T) {
	root := t.TempDir()
	m := newStorageManager(t, []string{root}, false)

	missing := storageCall(t, m, "causa-1", "list", `{"path":"`+filepath.Join(root, "no-existe")+`"}`)
	if missing["status"] != "failed" || !strings.Contains(missing["summary"].(string), "no existe") {
		t.Fatalf("ruta inexistente sin causa: %+v", missing)
	}

	if os.Geteuid() == 0 {
		t.Skip("como root los permisos no se aplican: la carpeta 0000 seguiría siendo legible")
	}
	privada := filepath.Join(root, "privada")
	if err := os.Mkdir(privada, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.Chmod(privada, 0o000); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	// t.TempDir borra al final: sin devolver el permiso, RemoveAll no puede entrar y el test falla.
	t.Cleanup(func() { _ = os.Chmod(privada, 0o700) })

	res := storageCall(t, m, "causa-2", "list", `{"path":"`+privada+`"}`)
	summary, _ := res["summary"].(string)
	if res["status"] != "failed" || !strings.Contains(summary, "permiso denegado") || !strings.Contains(summary, privada) {
		t.Fatalf("permiso denegado sin causa ni ruta: %+v", res)
	}
}

// El resumen del almacenamiento lleva rutas: la heurística base64 de summarize las convertía en
// «[redactado]» y el mensaje de error llegaba al panel sin decir dónde había fallado.
func TestStorageSummaryKeepsPathsAndStillRedactsSecrets(t *testing.T) {
	path := "/home/usuario/Proyecto2024/BackupFinal/app.log"
	if got := summarizePaths("No se pudo leer el directorio " + path); !strings.Contains(got, path) {
		t.Fatalf("la ruta se perdió en el resumen: %q", got)
	}
	secret := "sk-abcdefghijklmnopqrstuvwx"
	if got := summarizePaths("falló con " + secret); strings.Contains(got, secret) {
		t.Fatalf("una credencial con prefijo conocido debe seguir redactada: %q", got)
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

func TestStorageWriteBackupDoesNotFollowPlantedSymlink(t *testing.T) {
	// El nombre del `.bak` lo construye el connector (segundos predecibles), así que un enlace sembrado
	// dentro de la raíz con ese nombre haría que la COPIA escribiera fuera. La copia no debe seguir
	// enlaces: si el nombre ya existe, se busca otro.
	root := t.TempDir()
	target := filepath.Join(root, "nginx.conf")
	mustWrite(t, target, "viejo\n")
	victim := filepath.Join(t.TempDir(), "victima.txt")
	mustWrite(t, victim, "SECRETO-INTACTO")
	m := newStorageManager(t, []string{root}, true)
	m.now = func() time.Time { return time.Date(2026, 12, 6, 13, 14, 15, 0, time.UTC) }
	planted := target + ".bak-20261206131415"
	if err := os.Symlink(victim, planted); err != nil {
		t.Skipf("sin enlaces simbólicos: %v", err)
	}
	res := storageCall(t, m, "wb-1", "write", `{"path":"`+target+`","base64":"`+b64("nuevo\n")+`","backup":true}`)
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	if body, err := os.ReadFile(victim); err != nil || string(body) != "SECRETO-INTACTO" {
		t.Fatalf("la copia siguió el enlace y pisó la víctima: %q %v", body, err)
	}
	written := storageData(t, res, "written")
	backup, _ := written["backupPath"].(string)
	if backup == "" || backup == planted {
		t.Fatalf("no se eligió un nombre libre para la copia: %+v", written)
	}
	if body, err := os.ReadFile(backup); err != nil || string(body) != "viejo\n" {
		t.Fatalf("copia: %q %v", body, err)
	}
}

func TestStorageWriteKeepsSpecialModeBits(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "helper")
	mustWrite(t, target, "viejo\n")
	// Ojo: en Go los bits especiales no van en el literal octal (0o4755 se queda en 0755); se piden
	// con las constantes de FileMode.
	if err := os.Chmod(target, 0o755|os.ModeSetuid); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(target); err != nil || info.Mode()&os.ModeSetuid == 0 {
		t.Skipf("el sistema de ficheros no conserva setuid: %v %v", info.Mode(), err)
	}
	m := newStorageManager(t, []string{root}, true)
	res := storageCall(t, m, "wb-2", "write", `{"path":"`+target+`","base64":"`+b64("nuevo\n")+`"}`)
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	info, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	// Os.ModeSetuid se pierde si solo se copia Perm(): se guarda el bit especial.
	if info.Mode()&os.ModeSetuid == 0 {
		t.Fatalf("se perdió el bit setuid: %v", info.Mode())
	}
	_ = info
}

func TestStorageReadRejectsNonRegularFiles(t *testing.T) {
	// Un FIFO dentro de la raíz bloquearía la lectura (y el único hueco de acción) hasta que alguien
	// escriba en él. Solo se leen ficheros regulares.
	root := t.TempDir()
	fifo := filepath.Join(root, "cola")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Skipf("sin mkfifo: %v", err)
	}
	// Sin `storageCall`: su limpieza hace m.wait(), y un goroutine atascado en el FIFO colgaría la
	// prueba para siempre en vez de fallar.
	m := newStorageManager(t, []string{root}, false)
	col := newMsgCollector()
	m.attach(col.send)
	finished := make(chan struct{})
	go func() {
		m.handle(action("wb-3", "storage.read", `{"path":"`+fifo+`"}`))
		close(finished)
	}()
	select {
	case <-finished:
		if res := col.waitFor(t, isResult("wb-3")); res["status"] == "ok" {
			t.Fatalf("leyó un FIFO: %+v", res)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("storage.read se quedó bloqueado en un FIFO")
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
	// El único agregado que se descarta es el punto de montaje: la auditoría mide el disco real, no
	// las carpetas declaradas, así que los directorios de dentro se informan todos.
	dirs, _ := audit["topDirs"].([]any)
	if len(dirs) != 2 {
		t.Fatalf("directorios: %+v", dirs)
	}
	if dirs[0].(map[string]any)["path"] != root || dirs[0].(map[string]any)["bytes"] != float64(8*1024) {
		t.Fatalf("mayor directorio: %+v", dirs[0])
	}
	if dirs[1].(map[string]any)["path"] != sub || dirs[1].(map[string]any)["bytes"] != float64(4*1024) {
		t.Fatalf("segundo directorio: %+v", dirs[1])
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
	// La auditoría mide el PUNTO DE MONTAJE (el disco real), no las carpetas del explorador.
	if call.Name != "du" || !containsArg(call.Args, "-x") || call.Args[len(call.Args)-1] != m.mountPoint {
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

func TestFileAccessDropsRootThatResolvesToSlash(t *testing.T) {
	// `--allow-files=/srv/app` donde `/srv/app` es un enlace a `/` expondría el sistema entero.
	base := t.TempDir()
	link := filepath.Join(base, "raiz")
	if err := os.Symlink("/", link); err != nil {
		t.Skipf("sin enlaces simbólicos: %v", err)
	}
	m := newStorageManager(t, []string{link}, false)
	if len(m.fsRoots) != 0 {
		t.Fatalf("la raíz que resuelve a / no se descartó: %+v", m.fsRoots)
	}
	res := storageCall(t, m, "fr-1", "list", `{"path":"/etc"}`)
	if res["status"] == "ok" {
		t.Fatalf("listó fuera de las raíces: %+v", res)
	}
}

func TestFileAccessStoresRootResolved(t *testing.T) {
	base := t.TempDir()
	real := filepath.Join(base, "real")
	if err := os.Mkdir(real, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "enlace")
	if err := os.Symlink(real, link); err != nil {
		t.Skipf("sin enlaces simbólicos: %v", err)
	}
	m := newStorageManager(t, []string{link}, false)
	if len(m.fsRoots) != 1 || m.fsRoots[0] != real {
		t.Fatalf("la raíz se guardó sin resolver: %+v", m.fsRoots)
	}
}

func TestFileAccessAllOpensWholeSystem(t *testing.T) {
	m := newStorageManager(t, []string{"/"}, false)
	if len(m.fsRoots) != 1 || m.fsRoots[0] != "/" {
		t.Fatalf("la raíz / debe conservarse cuando se declara: %+v", m.fsRoots)
	}
	// Cualquier ruta absoluta cuelga de `/`; lo que sigue prohibido es lo relativo y los «..».
	if clean, reason := cleanPath(m.fsRoots, "/etc/hostname"); reason != "" || clean != "/etc/hostname" {
		t.Fatalf("ruta absoluta con raíz /: %q %q", clean, reason)
	}
	if _, reason := cleanPath(m.fsRoots, "/etc/../etc/hostname"); reason == "" {
		t.Fatal("«..» debe seguir rechazándose con raíz /")
	}
	if _, reason := cleanPath(m.fsRoots, "etc/hostname"); reason == "" {
		t.Fatal("una ruta relativa debe seguir rechazándose con raíz /")
	}
}

func TestResolveFileAccessAllAndList(t *testing.T) {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	fs.Bool("allow-files-all", false, "")
	fs.String("allow-files", "", "")
	fs.Bool("allow-files-write", false, "")
	if err := fs.Parse([]string{"--allow-files-all"}); err != nil {
		t.Fatal(err)
	}
	files, write, err := resolveFileAccess(fs, "", false, true, true, Config{AllowActions: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 || files[0] != "/" || write {
		t.Fatalf("files=%+v write=%v", files, write)
	}

	// `--allow-files-all` y `--allow-files=<dirs>` no se combinan: son dos intenciones distintas.
	fs2 := flag.NewFlagSet("run", flag.ContinueOnError)
	fs2.Bool("allow-files-all", false, "")
	fs2.String("allow-files", "", "")
	fs2.Bool("allow-files-write", false, "")
	if err := fs2.Parse([]string{"--allow-files-all", "--allow-files=/srv"}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := resolveFileAccess(fs2, "/srv", false, true, true, Config{AllowActions: true}); err == nil {
		t.Fatal("combinar los dos flags debe fallar")
	}
}

func TestResolveFileAccessAllFromConfig(t *testing.T) {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	fs.Bool("allow-files-all", false, "")
	fs.String("allow-files", "", "")
	fs.Bool("allow-files-write", false, "")
	if err := fs.Parse(nil); err != nil {
		t.Fatal(err)
	}
	files, _, err := resolveFileAccess(fs, "", false, false, true, Config{AllowActions: true, AllowFilesAll: true, AllowFilesWrite: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 || files[0] != "/" {
		t.Fatalf("la configuración guardada debe abrir /: %+v", files)
	}
}

func TestStorageDoesNotWaitForRunningAction(t *testing.T) {
	// Un escaneo de 29 minutos ocupa el hueco de acciones: navegar por las carpetas no puede quedarse
	// detrás de él (era el 504 del panel al entrar en un subdirectorio mientras se escaneaba).
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("hola"), 0o644); err != nil {
		t.Fatal(err)
	}
	m := newStorageManager(t, []string{root}, false)
	if !m.acquire() {
		t.Fatal("el hueco debía estar libre")
	}
	defer m.release() // el escaneo sigue «en curso» durante toda la prueba
	res := storageCall(t, m, "st-busy", "list", `{"path":"`+root+`"}`)
	if res["status"] != "ok" {
		t.Fatalf("la navegación esperó al escaneo: %+v", res)
	}
}

func TestFailedStorageResultHasNoNullData(t *testing.T) {
	// Un `*StorageResponse` nil dentro de `any` no es nil: sin esto viajaba como `"data":null` y el
	// parser del Worker descartaba el mensaje, así que todo fallo acababa en un 504 del panel.
	root := t.TempDir()
	m := newStorageManager(t, []string{root}, false)
	col := newMsgCollector()
	m.attach(col.send)
	t.Cleanup(func() { m.wait(); m.detach() })
	m.handle(action("f-1", "storage.list", `{"path":"/no-existe"}`))
	msg := col.waitFor(t, isResult("f-1"))
	if msg["status"] == "ok" {
		t.Fatalf("%+v", msg)
	}
	if data, ok := msg["data"]; ok && data != nil {
		t.Fatalf("data debía faltar: %+v", msg)
	}
	encoded, err := json.Marshal(msg)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), `"data"`) {
		t.Fatalf("no debe viajar data en un fallo: %s", encoded)
	}
}

func TestStorageRemoveDeletesFilesAndFolders(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "suelto.txt")
	if err := os.WriteFile(file, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "carpeta")
	if err := os.MkdirAll(filepath.Join(dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "sub", "dentro.txt"), []byte("y"), 0o644); err != nil {
		t.Fatal(err)
	}
	m := newStorageManager(t, []string{root}, true)
	res := storageCall(t, m, "rm-1", "remove", `{"paths":["`+file+`","`+dir+`"]}`)
	if res["status"] != "ok" {
		t.Fatalf("%+v", res)
	}
	data := storageData(t, res, "removed")
	if len(data["removed"].([]any)) != 2 {
		t.Fatalf("%+v", data)
	}
	// Una carpeta se lleva su contenido: es lo que pide el panel.
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("la carpeta sigue ahí: %v", err)
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatalf("el fichero sigue ahí: %v", err)
	}
}

func TestStorageRemoveRefusesRootsAndOutsidePaths(t *testing.T) {
	root := t.TempDir()
	m := newStorageManager(t, []string{root}, true)
	// La raíz declarada no se borra: dejaría el almacenamiento apuntando a la nada.
	res := storageCall(t, m, "rm-2", "remove", `{"paths":["`+root+`"]}`)
	if res["status"] != "rejected" || !strings.Contains(res["summary"].(string), "raíz") {
		t.Fatalf("%+v", res)
	}
	// Fuera de las raíces: ni se toca.
	res = storageCall(t, m, "rm-3", "remove", `{"paths":["/etc/hostname"]}`)
	if res["status"] != "rejected" {
		t.Fatalf("%+v", res)
	}
	// Y nada se borró de verdad.
	if _, err := os.Stat("/etc/hostname"); err != nil {
		t.Fatalf("se tocó /etc: %v", err)
	}
}

func TestStorageRemoveNeedsWritePermission(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "a.txt")
	if err := os.WriteFile(file, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	m := newStorageManager(t, []string{root}, false) // sin --allow-files-write
	res := storageCall(t, m, "rm-4", "remove", `{"paths":["`+file+`"]}`)
	if res["status"] != "rejected" || !strings.Contains(res["summary"].(string), "allow-files-write") {
		t.Fatalf("%+v", res)
	}
	if _, err := os.Stat(file); err != nil {
		t.Fatalf("borró sin permiso: %v", err)
	}
}

func TestStorageRemoveIsAllOrNothingOnRead(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "b.txt")
	if err := os.WriteFile(file, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	m := newStorageManager(t, []string{root}, true)
	// La segunda ruta no existe: la primera NO debe borrarse (se comprueba todo antes de tocar nada).
	res := storageCall(t, m, "rm-5", "remove", `{"paths":["`+file+`","`+filepath.Join(root, "fantasma")+`"]}`)
	if res["status"] != "failed" {
		t.Fatalf("%+v", res)
	}
	if _, err := os.Stat(file); err != nil {
		t.Fatalf("se borró pese al fallo: %v", err)
	}
}
