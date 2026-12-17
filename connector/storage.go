package main

// Canal de almacenamiento (Fase 7, S4/S5). Contrato: src/lib/admin-protocol.ts (tipos Storage*).
//
// El connector solo opera dentro de los directorios declarados al registrarse con
// `--allow-files=<dir1,dir2>`; escribir exige además `--allow-files-write`. La comprobación de rutas
// es la MISMA que usa av.scan (cleanPath + insideRoots + insideRootsResolved): ruta absoluta, sin
// «..» y con el enlace resuelto dentro de la raíz. Nada se inventa: si un dato no se pudo medir, no
// se envía.

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	storageMaxReadBytes  = 4 << 20   // STORAGE_MAX_READ_BYTES: descarga máxima de storage.read
	storageMaxTextBytes  = 256 << 10 // STORAGE_MAX_TEXT_BYTES: límite del editor rápido
	storageMaxWriteBytes = 4 << 20   // el Worker también acota la subida a 4 MiB
	storageBinarySniff   = 8 << 10   // NUL en los primeros 8 KiB ⇒ binario
	storageMaxEntries    = 500       // entradas por listado
	storageTopDirs       = 10        // mayores directorios del informe
	storageBiggestFiles  = 20        // mayores ficheros del informe
	storageAuditTimeout  = 120 * time.Second
	storageDuLineLimit   = 4000 // líneas de du que se llegan a mirar
	storageWalkLimit     = 200_000
	storageMaxRemove     = 20 // rutas por operación de borrado
)

// Formas de src/lib/admin-protocol.ts.

type StorageUsage struct {
	Mount      string `json:"mount"`
	TotalBytes uint64 `json:"totalBytes"`
	UsedBytes  uint64 `json:"usedBytes"`
	FreeBytes  uint64 `json:"freeBytes"`
	MeasuredAt string `json:"measuredAt"`
}

type StorageDirSize struct {
	Path  string `json:"path"`
	Bytes int64  `json:"bytes"`
}

type StorageEntry struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Dir  bool   `json:"dir"`
	// null en directorios.
	SizeBytes  *int64  `json:"sizeBytes"`
	ModifiedAt *string `json:"modifiedAt"`
}

type StorageAudit struct {
	Usage        StorageUsage     `json:"usage"`
	TopDirs      []StorageDirSize `json:"topDirs"`
	BiggestFiles []StorageEntry   `json:"biggestFiles"`
	Roots        []string         `json:"roots"`
	MeasuredAt   string           `json:"measuredAt"`
}

type StorageListing struct {
	Path string `json:"path"`
	// null en la raíz declarada.
	Parent     *string        `json:"parent"`
	Entries    []StorageEntry `json:"entries"`
	MeasuredAt string         `json:"measuredAt"`
}

type StorageDownload struct {
	Path      string `json:"path"`
	Base64    string `json:"base64"`
	SizeBytes int64  `json:"sizeBytes"`
}

type StorageText struct {
	Path       string  `json:"path"`
	Text       string  `json:"text"`
	SizeBytes  int64   `json:"sizeBytes"`
	ModifiedAt *string `json:"modifiedAt"`
	// true si el fichero no parece texto: no se devuelve contenido.
	Binary bool `json:"binary"`
}

type StorageRemoved struct {
	Removed   []string `json:"removed"`
	RemovedAt string   `json:"removedAt"`
}

type StorageWritten struct {
	Path         string  `json:"path"`
	BytesWritten int     `json:"bytesWritten"`
	BackupPath   *string `json:"backupPath"`
	WrittenAt    string  `json:"writtenAt"`
}

// StorageResponse es la unión `{op, …}` del contrato: solo lleva la clave de la operación.
type StorageResponse struct {
	Op      string           `json:"op"`
	Audit   *StorageAudit    `json:"audit,omitempty"`
	Listing *StorageListing  `json:"listing,omitempty"`
	File    *StorageDownload `json:"file,omitempty"`
	Text    *StorageText     `json:"text,omitempty"`
	Written *StorageWritten  `json:"written,omitempty"`
	Removed *StorageRemoved  `json:"removed,omitempty"`
}

// storageRequest es una petición ya validada contra las raíces declaradas.
type storageRequest struct {
	Op     string
	Path   string
	Base64 string
	Backup bool
	Paths  []string // solo en `remove`
}

// --- validación ---

// rawStorageArgs es lo que llega en `args`; los punteros distinguen «ausente» de «vacío».
type rawStorageArgs struct {
	Op     *string   `json:"op"`
	Path   *string   `json:"path"`
	Base64 *string   `json:"base64"`
	Backup *bool     `json:"backup"`
	Paths  *[]string `json:"paths"`
}

// validateStorage comprueba una acción `storage.*` y sus argumentos (el Worker no es de fiar).
func (m *ActionManager) validateStorage(action string, raw json.RawMessage) (actionRequest, string) {
	if len(m.fileRoots()) == 0 {
		return actionRequest{}, "No hay carpetas abiertas en este servidor: ábrelas en la pestaña «Permisos» (o con --allow-files)"
	}
	var args rawStorageArgs
	if trimmed := bytes.TrimSpace(raw); len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&args); err != nil {
			return actionRequest{}, "Argumentos no válidos"
		}
	}
	op := strings.TrimPrefix(action, "storage.")
	req := actionRequest{Action: action, Storage: &storageRequest{Op: op}}
	switch op {
	case "audit":
		// El Worker puede reenviar la StorageRequest entera ({op:"audit"}): `op` se ignora porque el
		// nombre de la acción manda.
		if args.Path != nil || args.Base64 != nil || args.Backup != nil {
			return actionRequest{}, "Esta acción no admite argumentos"
		}
	case "list", "read", "text":
		if args.Path == nil || args.Base64 != nil || args.Backup != nil {
			return actionRequest{}, "Argumentos no válidos: se requiere path"
		}
		clean, reason := cleanPath(m.fileRoots(), *args.Path)
		if reason != "" {
			return actionRequest{}, reason
		}
		req.Storage.Path = clean
	case "write":
		if args.Path == nil || args.Base64 == nil {
			return actionRequest{}, "Argumentos no válidos: se requieren path y base64"
		}
		if !m.filesWritable() {
			return actionRequest{}, "La escritura no está habilitada en este servidor (permiso de escritura: pestaña «Permisos» o --allow-files-write)"
		}
		// Se acota antes de decodificar: un base64 enorme no debe llegar a memoria.
		if len(*args.Base64) > (storageMaxWriteBytes*4/3)+8 {
			return actionRequest{}, "El contenido supera el límite de 4 MiB"
		}
		clean, reason := cleanPath(m.fileRoots(), *args.Path)
		if reason != "" {
			return actionRequest{}, reason
		}
		req.Storage.Path = clean
		req.Storage.Base64 = *args.Base64
		req.Storage.Backup = args.Backup != nil && *args.Backup
	case "remove":
		if args.Paths == nil || args.Path != nil || args.Base64 != nil {
			return actionRequest{}, "Argumentos no válidos: se requiere paths"
		}
		if !m.filesWritable() {
			return actionRequest{}, "El borrado no está habilitado en este servidor (permiso de escritura: pestaña «Permisos» o --allow-files-write)"
		}
		if len(*args.Paths) == 0 || len(*args.Paths) > storageMaxRemove {
			return actionRequest{}, fmt.Sprintf("Se pueden borrar entre 1 y %d rutas por operación", storageMaxRemove)
		}
		clean := make([]string, 0, len(*args.Paths))
		for _, raw := range *args.Paths {
			c, reason := cleanPath(m.fileRoots(), raw)
			if reason != "" {
				return actionRequest{}, reason
			}
			// La raíz declarada no se borra: dejaría el almacenamiento apuntando a la nada.
			if c == "/" {
				return actionRequest{}, "No se puede borrar la raíz del sistema"
			}
			for _, root := range m.fileRoots() {
				if c == root {
					return actionRequest{}, "No se puede borrar la raíz declarada del almacenamiento"
				}
			}
			clean = append(clean, c)
		}
		req.Storage.Paths = clean
	default:
		return actionRequest{}, "Acción no permitida"
	}
	return req, ""
}

// --- despacho ---

// executeStorage ejecuta la operación y devuelve estado, resumen y la carga útil del contrato.
func (m *ActionManager) executeStorage(req storageRequest) (string, string, *StorageResponse) {
	switch req.Op {
	case "audit":
		return m.storageAudit()
	case "list":
		return m.storageList(req.Path)
	case "read":
		return m.storageRead(req.Path)
	case "text":
		return m.storageText(req.Path)
	case "write":
		return m.storageWrite(req)
	case "remove":
		return m.storageRemove(req)
	}
	return "rejected", "Operación de almacenamiento no permitida", nil
}

// --- auditoría de espacio ---

func (m *ActionManager) storageAudit() (string, string, *StorageResponse) {
	usage, err := m.storageUsage()
	if err != nil {
		return "failed", "No se pudo medir el uso de disco del punto de montaje", nil
	}
	ctx, cancel := context.WithTimeout(m.root(), storageAuditTimeout)
	defer cancel()
	audit := StorageAudit{
		Usage:        usage,
		TopDirs:      m.storageTopDirs(ctx),
		BiggestFiles: m.storageBiggestFiles(),
		Roots:        append([]string{}, m.fileRoots()...),
		MeasuredAt:   m.measuredAt(),
	}
	percent := uint64(0)
	if audit.Usage.TotalBytes > 0 {
		percent = audit.Usage.UsedBytes * 100 / audit.Usage.TotalBytes
	}
	summary := fmt.Sprintf("Disco %d %% usado · %d directorios y %d ficheros mayores medidos", percent, len(audit.TopDirs), len(audit.BiggestFiles))
	return "ok", summary, &StorageResponse{Op: "audit", Audit: &audit}
}

// storageUsage mide el punto de montaje con Statfs (sin procesos externos).
func (m *ActionManager) storageUsage() (StorageUsage, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(m.mountPoint, &st); err != nil {
		return StorageUsage{}, err
	}
	unit := uint64(st.Bsize)
	total := st.Blocks * unit
	free := st.Bavail * unit
	if free > total {
		free = total
	}
	return StorageUsage{Mount: m.mountPoint, TotalBytes: total, UsedBytes: total - free, FreeBytes: free, MeasuredAt: m.measuredAt()}, nil
}

// storageTopDirs corre `du -x -k -d1` sobre el PUNTO DE MONTAJE, no sobre las raíces del explorador:
// lo que llena el disco está fuera de las carpetas declaradas, y esta medición es de solo lectura.
// `-x` la mantiene en el mismo sistema de ficheros (sin contar /proc, /sys ni otros montajes).
func (m *ActionManager) storageTopDirs(ctx context.Context) []StorageDirSize {
	bin, err := m.lookPath("du")
	if err != nil {
		return []StorageDirSize{}
	}
	args := []string{"-x", "-k", "-d", "1", m.mountPoint}
	res := m.run(ctx, bin, args...)
	if res.Err != nil || (res.Code != 0 && res.Code != 1) {
		// du sale 1 si algún subdirectorio no se pudo leer: lo medido sigue siendo real.
		return []StorageDirSize{}
	}
	return parseDu(string(res.Stdout), []string{m.mountPoint})
}

// parseDu lee la salida de `du -x -k -d1` («KiB<TAB>ruta») y devuelve los mayores directorios;
// los agregados de las propias raíces se descartan porque no son un consumidor concreto.
func parseDu(out string, roots []string) []StorageDirSize {
	isRoot := func(p string) bool {
		for _, root := range roots {
			if p == root {
				return true
			}
		}
		return false
	}
	dirs := []StorageDirSize{}
	for _, line := range strings.Split(out, "\n") {
		if len(dirs) >= storageDuLineLimit {
			break
		}
		size, path, ok := strings.Cut(strings.TrimRight(line, "\r"), "\t")
		if !ok {
			continue
		}
		kb, err := strconv.ParseInt(strings.TrimSpace(size), 10, 64)
		if err != nil || kb < 0 {
			continue
		}
		path = strings.TrimSpace(path)
		if path == "" || isRoot(path) {
			continue
		}
		dirs = append(dirs, StorageDirSize{Path: truncateRunes(path, 4096), Bytes: kb * 1024})
	}
	sort.SliceStable(dirs, func(i, j int) bool { return dirs[i].Bytes > dirs[j].Bytes })
	if len(dirs) > storageTopDirs {
		dirs = dirs[:storageTopDirs]
	}
	return dirs
}

// storageBiggestFiles recorre las raíces y devuelve los ficheros regulares más grandes (sin seguir
// enlaces simbólicos: un enlace no debe hacer que se mida fuera de la raíz).
func (m *ActionManager) storageBiggestFiles() []StorageEntry {
	files := []StorageEntry{}
	visited := 0
	for _, root := range m.fileRoots() {
		_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				if d != nil && d.IsDir() {
					return fs.SkipDir
				}
				return nil
			}
			visited++
			if visited > storageWalkLimit {
				return fs.SkipAll
			}
			if d.IsDir() || !d.Type().IsRegular() {
				return nil
			}
			info, err := d.Info()
			if err != nil {
				return nil
			}
			size := info.Size()
			modified := isoTime(info.ModTime())
			files = append(files, StorageEntry{Name: d.Name(), Path: path, Dir: false, SizeBytes: &size, ModifiedAt: &modified})
			return nil
		})
	}
	sort.SliceStable(files, func(i, j int) bool { return *files[i].SizeBytes > *files[j].SizeBytes })
	if len(files) > storageBiggestFiles {
		files = files[:storageBiggestFiles]
	}
	return files
}

// --- explorador ---

func (m *ActionManager) storageList(path string) (string, string, *StorageResponse) {
	info, err := os.Stat(path)
	if err != nil {
		return "failed", storageFailure("No se pudo abrir", path, err), nil
	}
	if !info.IsDir() {
		return "rejected", "La ruta no es un directorio", nil
	}
	raw, err := os.ReadDir(path)
	if err != nil {
		return "failed", storageFailure("No se pudo leer el directorio", path, err), nil
	}
	entries := make([]StorageEntry, 0, len(raw))
	for _, de := range raw {
		if entry, ok := m.storageEntry(path, de); ok {
			entries = append(entries, entry)
		}
	}
	// Directorios primero y después por nombre (sin distinguir mayúsculas).
	sort.SliceStable(entries, func(i, j int) bool {
		if entries[i].Dir != entries[j].Dir {
			return entries[i].Dir
		}
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})
	if len(entries) > storageMaxEntries {
		entries = entries[:storageMaxEntries]
	}
	var parent *string
	if !m.isFileRoot(path) {
		up := filepath.Dir(path)
		parent = &up
	}
	listing := StorageListing{Path: path, Parent: parent, Entries: entries, MeasuredAt: m.measuredAt()}
	return "ok", fmt.Sprintf("%d entradas", len(entries)), &StorageResponse{Op: "list", Listing: &listing}
}

// storageEntry describe una entrada; ok=false si es un enlace que sale de las raíces (no se anuncia
// algo que después no se podría abrir).
func (m *ActionManager) storageEntry(dir string, de fs.DirEntry) (StorageEntry, bool) {
	full := filepath.Join(dir, de.Name())
	info, err := os.Lstat(full)
	if err != nil {
		return StorageEntry{}, false
	}
	if info.Mode()&os.ModeSymlink != 0 {
		resolved, err := filepath.EvalSymlinks(full)
		if err != nil || !insideRootsResolved(m.fileRoots(), resolved) {
			return StorageEntry{}, false
		}
		if info, err = os.Stat(full); err != nil {
			return StorageEntry{}, false
		}
	}
	entry := StorageEntry{Name: de.Name(), Path: full, Dir: info.IsDir()}
	if !entry.Dir {
		size := info.Size()
		entry.SizeBytes = &size
	}
	modified := isoTime(info.ModTime())
	entry.ModifiedAt = &modified
	return entry, true
}

// --- descarga y editor ---

func (m *ActionManager) storageRead(path string) (string, string, *StorageResponse) {
	info, err := os.Stat(path)
	if err != nil {
		return "failed", storageFailure("No se pudo leer", path, err), nil
	}
	if info.IsDir() {
		return "rejected", "La ruta es un directorio", nil
	}
	// Solo ficheros regulares: abrir un FIFO (o un dispositivo) bloquearía la acción, y con ella el
	// único hueco de acciones del servidor, hasta que alguien escribiera en él.
	if !info.Mode().IsRegular() {
		return "rejected", "La ruta no es un fichero regular", nil
	}
	if info.Size() > storageMaxReadBytes {
		return "rejected", "El fichero supera el límite de 4 MiB", nil
	}
	data, err := readAtMost(path, storageMaxReadBytes)
	if err != nil {
		return "failed", storageFailure("No se pudo leer el fichero", path, err), nil
	}
	if len(data) > storageMaxReadBytes {
		return "rejected", "El fichero supera el límite de 4 MiB", nil
	}
	file := StorageDownload{Path: path, Base64: base64.StdEncoding.EncodeToString(data), SizeBytes: int64(len(data))}
	return "ok", fmt.Sprintf("%d bytes", len(data)), &StorageResponse{Op: "read", File: &file}
}

func (m *ActionManager) storageText(path string) (string, string, *StorageResponse) {
	info, err := os.Stat(path)
	if err != nil {
		return "failed", storageFailure("No se pudo leer", path, err), nil
	}
	if info.IsDir() {
		return "rejected", "La ruta es un directorio", nil
	}
	if !info.Mode().IsRegular() {
		return "rejected", "La ruta no es un fichero regular", nil
	}
	if info.Size() > storageMaxTextBytes {
		return "rejected", "El fichero supera el límite de 256 KiB", nil
	}
	data, err := readAtMost(path, storageMaxTextBytes)
	if err != nil {
		return "failed", storageFailure("No se pudo leer el fichero", path, err), nil
	}
	if len(data) > storageMaxTextBytes {
		return "rejected", "El fichero supera el límite de 256 KiB", nil
	}
	sniff := data
	if len(sniff) > storageBinarySniff {
		sniff = sniff[:storageBinarySniff]
	}
	binary := bytes.IndexByte(sniff, 0) >= 0
	text := StorageText{Path: path, SizeBytes: info.Size(), ModifiedAt: ptr(isoTime(info.ModTime())), Binary: binary}
	if !binary {
		text.Text = string(data)
	}
	summary := fmt.Sprintf("Texto de %d bytes", len(data))
	if binary {
		summary = "El fichero no parece texto"
	}
	return "ok", summary, &StorageResponse{Op: "text", Text: &text}
}

// readAtMost lee como mucho limit+1 bytes (basta para saber que el fichero se pasa del límite).
func readAtMost(path string, limit int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, limit+1))
}

// --- escritura ---

func (m *ActionManager) storageWrite(req storageRequest) (string, string, *StorageResponse) {
	if !m.filesWritable() {
		return "rejected", "La escritura no está habilitada en este servidor (permiso de escritura: pestaña «Permisos» o --allow-files-write)", nil
	}
	data, err := base64.StdEncoding.DecodeString(req.Base64)
	if err != nil {
		return "rejected", "El contenido no es base64 válido", nil
	}
	if len(data) > storageMaxWriteBytes {
		return "rejected", "El contenido supera el límite de 4 MiB", nil
	}
	dir := filepath.Dir(req.Path)
	if info, err := os.Stat(dir); err != nil {
		return "failed", storageFailure("No se pudo acceder al directorio de destino", dir, err), nil
	} else if !info.IsDir() {
		return "failed", "El destino no es un directorio: " + truncateRunes(dir, 300), nil
	}
	perm := os.FileMode(0o644)
	var backupPath *string
	if info, err := os.Stat(req.Path); err == nil {
		if info.IsDir() {
			return "failed", "La ruta es un directorio", nil
		}
		perm = info.Mode() & (os.ModePerm | os.ModeSetuid | os.ModeSetgid | os.ModeSticky)
		if req.Backup {
			// La copia lleva marca de tiempo y se escribe completa antes de tocar el original.
			name, err := copyFile(req.Path, req.Path+".bak-"+m.now().UTC().Format("20060102150405"), perm)
			if err != nil {
				return "failed", storageFailure("No se pudo crear la copia de seguridad de", req.Path, err), nil
			}
			backupPath = &name
		}
	}
	// Escritura atómica: temporal en el MISMO directorio y rename (nunca un fichero a medias).
	tmp, err := os.CreateTemp(dir, ".agents-city-*.tmp")
	if err != nil {
		return "failed", storageFailure("No se pudo crear el fichero temporal en", dir, err), nil
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName) // no-op tras el rename
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return "failed", storageFailure("No se pudo escribir", tmpName, err), nil
	}
	// El chmod va DESPUÉS de escribir: en POSIX, escribir en un fichero le quita setuid/setgid.
	if err := tmp.Chmod(perm); err != nil {
		tmp.Close()
		return "failed", storageFailure("No se pudo preparar el fichero temporal", tmpName, err), nil
	}
	if err := tmp.Close(); err != nil {
		return "failed", storageFailure("No se pudo escribir", tmpName, err), nil
	}
	if err := os.Rename(tmpName, req.Path); err != nil {
		return "failed", storageFailure("No se pudo reemplazar", req.Path, err), nil
	}
	written := StorageWritten{Path: req.Path, BytesWritten: len(data), BackupPath: backupPath, WrittenAt: m.measuredAt()}
	return "ok", fmt.Sprintf("%d bytes escritos", len(data)), &StorageResponse{Op: "write", Written: &written}
}

// copyFile copia origin en un nombre LIBRE a partir de `base`, conservando el modo, y devuelve el
// nombre usado. Con O_EXCL nunca se sigue un enlace preexistente: el nombre del `.bak` tiene segundos
// predecibles, así que uno sembrado dentro de la raíz apuntando fuera haría que la copia escribiera
// fuera de las raíces. Si el nombre está ocupado se prueba con un sufijo (dos guardados en el mismo
// segundo tampoco pisan la copia buena).
func copyFile(origin, base string, perm os.FileMode) (string, error) {
	src, err := os.Open(origin)
	if err != nil {
		return "", err
	}
	defer src.Close()
	for attempt := 0; attempt < 100; attempt++ {
		name := base
		if attempt > 0 {
			name = fmt.Sprintf("%s-%d", base, attempt)
		}
		dst, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		if err != nil {
			return "", err
		}
		if _, err := io.Copy(dst, src); err != nil {
			dst.Close()
			os.Remove(name)
			return "", err
		}
		if err := dst.Close(); err != nil {
			os.Remove(name)
			return "", err
		}
		return name, nil
	}
	return "", errors.New("no hay nombre libre para la copia")
}

// --- utilidades ---

// serviceUser es el usuario con el que corre el servicio (lo crea install.sh). Aparece en los
// mensajes de permiso porque «permiso denegado» a secas no dice quién necesita el permiso.
const serviceUser = "agentscity"

// storageCause traduce el error del sistema a una causa concreta. Sin esto, un fallo de permisos se
// resumía en «No se pudo abrir la ruta» y en el panel se veía como un 502 sin motivo: el
// administrador no podía saber que el problema era del sistema operativo y no del connector.
func storageCause(err error) string {
	switch {
	case errors.Is(err, fs.ErrPermission):
		return "permiso denegado para el usuario del servicio (" + serviceUser + ")"
	case errors.Is(err, fs.ErrNotExist):
		return "la ruta no existe"
	case errors.Is(err, syscall.ENOTDIR):
		return "un componente de la ruta no es un directorio"
	case errors.Is(err, syscall.ELOOP):
		return "demasiados enlaces simbólicos"
	case errors.Is(err, syscall.ENOSPC):
		return "no queda espacio en el disco"
	case errors.Is(err, syscall.EROFS):
		return "el sistema de ficheros es de solo lectura"
	case errors.Is(err, syscall.EMFILE), errors.Is(err, syscall.ENFILE):
		return "el servicio agotó sus descriptores de fichero"
	}
	if msg := err.Error(); msg != "" {
		return msg
	}
	return "error desconocido"
}

// storageFailure arma el mensaje con la ruta y la causa: qué falló, dónde y por qué.
func storageFailure(prefix, path string, err error) string {
	return prefix + " " + truncateRunes(path, 300) + ": " + storageCause(err)
}

func (m *ActionManager) isFileRoot(path string) bool {
	for _, root := range m.fileRoots() {
		if path == root {
			return true
		}
	}
	return false
}

func ptr(s string) *string { return &s }

// storageRemove borra ficheros y carpetas (una carpeta se lleva su contenido: es lo que pide el panel).
// Primero se comprueba TODO y solo después se borra: un path inválido no debe dejar media lista borrada
// sin devolver nada. `Lstat` no sigue enlaces, así que borrar un enlace borra el enlace, nunca su destino.
func (m *ActionManager) storageRemove(req storageRequest) (string, string, *StorageResponse) {
	if !m.filesWritable() {
		return "rejected", "El borrado no está habilitado en este servidor (permiso de escritura: pestaña «Permisos» o --allow-files-write)", nil
	}
	if len(req.Paths) == 0 {
		return "rejected", "No hay rutas que borrar", nil
	}
	type target struct {
		path string
		dir  bool
	}
	targets := make([]target, 0, len(req.Paths))
	for _, p := range req.Paths {
		info, err := os.Lstat(p)
		if err != nil {
			// Ni se empieza: nada borrado y el motivo real (permiso, no existe…).
			return "failed", storageFailure("No se pudo leer", p, err), nil
		}
		targets = append(targets, target{path: p, dir: info.IsDir()})
	}
	removed := make([]string, 0, len(targets))
	for _, t := range targets {
		var err error
		if t.dir {
			err = os.RemoveAll(t.path)
		} else {
			err = os.Remove(t.path)
		}
		if err != nil {
			// Se dice cuántos se borraron: el resultado parcial es un hecho, no se disimula.
			return "failed", fmt.Sprintf("Se borraron %d de %d elementos; %s", len(removed), len(targets), storageFailure("falló al borrar", t.path, err)), nil
		}
		removed = append(removed, t.path)
	}
	status := "ok"
	summary := fmt.Sprintf("Borrados %d elementos", len(removed))
	if len(removed) == 1 {
		summary = "Borrado 1 elemento"
	}
	if len(targets) == 1 && targets[0].dir {
		summary += " (carpeta con su contenido)"
	}
	return status, summary, &StorageResponse{Op: "remove", Removed: &StorageRemoved{Removed: removed, RemovedAt: m.measuredAt()}}
}
