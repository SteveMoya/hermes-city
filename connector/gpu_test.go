package main

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestParseNvidiaSMI(t *testing.T) {
	one, err := parseNvidiaSMI("NVIDIA GeForce RTX 3080, 35, 1024, 10240\n")
	if err != nil || len(one) != 1 {
		t.Fatalf("1 GPU: %+v %v", one, err)
	}
	g := one[0]
	if g.Name != "NVIDIA GeForce RTX 3080" || g.Util != 35 || g.MemUsedBytes == nil || *g.MemUsedBytes != 1024*1024*1024 || g.MemTotalBytes == nil || *g.MemTotalBytes != 10240*1024*1024 {
		t.Fatalf("1 GPU mal leída: %+v", g)
	}

	two, err := parseNvidiaSMI("Tesla T4, 0, 0, 15360\nTesla T4, 87, 9000, 15360\n")
	if err != nil || len(two) != 2 || two[1].Util != 87 {
		t.Fatalf("2 GPU: %+v %v", two, err)
	}

	// Memoria «[N/A]»: la GPU sale sin memoria, nunca con un valor inventado.
	na, err := parseNvidiaSMI("NVIDIA A100, 12, [N/A], [N/A]\n")
	if err != nil || len(na) != 1 || na[0].MemUsedBytes != nil || na[0].MemTotalBytes != nil {
		t.Fatalf("memoria N/A: %+v %v", na, err)
	}
	// Uso «[N/A]»: esa GPU no se informa.
	if got, _ := parseNvidiaSMI("NVIDIA A100, [N/A], 1, 2\n"); len(got) != 0 {
		t.Fatalf("uso N/A no debe inventar: %+v", got)
	}

	for _, garbage := range []string{"", "\n\n", "No devices were found\n", "a, b, c, d\n", "GPU, 150, 1, 2\n", "GPU, -1, 1, 2\n"} {
		if got, _ := parseNvidiaSMI(garbage); len(got) != 0 {
			t.Fatalf("basura %q debe dar 0 GPU: %+v", garbage, got)
		}
	}

	// Como mucho 8 GPU.
	many := ""
	for range 12 {
		many += "GPU, 1, 1, 2\n"
	}
	if got, _ := parseNvidiaSMI(many); len(got) != maxGPUs {
		t.Fatalf("tope de GPU: %d", len(got))
	}

	// Nombre con caracteres de control o larguísimo: se limpia y se recorta.
	got, _ := parseNvidiaSMI("GPU\x1b[31m rara xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx, 5, 1, 2\n")
	if len(got) != 1 || len(got[0].Name) > maxGPUNameLen {
		t.Fatalf("nombre sin acotar: %+v", got)
	}
	for _, r := range got[0].Name {
		if r < 0x20 || r == 0x7f {
			t.Fatalf("nombre con control: %q", got[0].Name)
		}
	}
}

func fakeGPUReader(t *testing.T, look func(string) (string, error), run func(ctx context.Context, name string, args ...string) ([]byte, error)) (*gpuReader, *int) {
	t.Helper()
	looks := 0
	return &gpuReader{
		sysRoot: t.TempDir(),
		timeout: 50 * time.Millisecond,
		lookPath: func(name string) (string, error) {
			looks++
			return look(name)
		},
		run: run,
	}, &looks
}

func TestGPUReaderNvidiaAndTimeout(t *testing.T) {
	var gotArgs []string
	r, _ := fakeGPUReader(t, func(string) (string, error) { return "/usr/bin/nvidia-smi", nil }, func(_ context.Context, name string, args ...string) ([]byte, error) {
		gotArgs = append([]string{name}, args...)
		return []byte("Tesla T4, 40, 100, 200\n"), nil
	})
	gpus := r.Read()
	if len(gpus) != 1 || gpus[0].Util != 40 {
		t.Fatalf("nvidia-smi: %+v", gpus)
	}
	want := []string{"/usr/bin/nvidia-smi", "--query-gpu=name,utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"}
	if len(gotArgs) != len(want) {
		t.Fatalf("argumentos: %v", gotArgs)
	}
	for i := range want {
		if gotArgs[i] != want[i] {
			t.Fatalf("argumentos: %v", gotArgs)
		}
	}

	// Un nvidia-smi colgado se corta por el plazo y el latido sigue sin GPU.
	slow, _ := fakeGPUReader(t, func(string) (string, error) { return "/usr/bin/nvidia-smi", nil }, func(ctx context.Context, _ string, _ ...string) ([]byte, error) {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(5 * time.Second):
			return []byte("Tesla T4, 40, 100, 200\n"), nil
		}
	})
	start := time.Now()
	if got := slow.Read(); len(got) != 0 {
		t.Fatalf("tras el plazo no hay GPU: %+v", got)
	}
	if time.Since(start) > 2*time.Second {
		t.Fatal("el plazo no cortó la orden")
	}
}

func TestGPUReaderCachesMissingNvidiaSMI(t *testing.T) {
	r, looks := fakeGPUReader(t, func(string) (string, error) { return "", errors.New("no encontrado") }, func(context.Context, string, ...string) ([]byte, error) {
		t.Fatal("sin nvidia-smi no se ejecuta nada")
		return nil, nil
	})
	for range 3 {
		if got := r.Read(); len(got) != 0 {
			t.Fatalf("sin GPU no se inventa: %+v", got)
		}
	}
	if *looks != 1 {
		t.Fatalf("nvidia-smi se buscó %d veces, debe ser 1", *looks)
	}
}

func TestReadSysfsGPUs(t *testing.T) {
	root := t.TempDir()
	drm := filepath.Join(root, "class", "drm")
	writeFile(t, filepath.Join(drm, "card0", "device", "gpu_busy_percent"), "23\n")
	writeFile(t, filepath.Join(drm, "card0", "device", "vendor"), "0x1002\n")
	writeFile(t, filepath.Join(drm, "card0", "device", "mem_info_vram_used"), "1073741824\n")
	writeFile(t, filepath.Join(drm, "card0", "device", "mem_info_vram_total"), "8589934592\n")
	// Un conector de pantalla (card0-DP-1) no es otra GPU.
	writeFile(t, filepath.Join(drm, "card0-DP-1", "device", "gpu_busy_percent"), "99\n")
	// Intel sin memoria propia.
	writeFile(t, filepath.Join(drm, "card1", "device", "gpu_busy_percent"), "7\n")
	writeFile(t, filepath.Join(drm, "card1", "device", "vendor"), "0x8086\n")
	// Tarjeta sin gpu_busy_percent: no se informa.
	writeFile(t, filepath.Join(drm, "card2", "device", "vendor"), "0x10de\n")
	// Valor ilegible: no se informa.
	writeFile(t, filepath.Join(drm, "card3", "device", "gpu_busy_percent"), "mucho\n")

	gpus := readSysfsGPUs(root)
	if len(gpus) != 2 {
		t.Fatalf("GPU por sysfs: %+v", gpus)
	}
	amd, intel := gpus[0], gpus[1]
	if amd.Name != "AMD GPU (card0)" || amd.Util != 23 || amd.MemUsedBytes == nil || *amd.MemUsedBytes != 1<<30 || *amd.MemTotalBytes != 8<<30 {
		t.Fatalf("AMD: %+v", amd)
	}
	if intel.Name != "Intel GPU (card1)" || intel.Util != 7 || intel.MemUsedBytes != nil {
		t.Fatalf("Intel: %+v", intel)
	}

	// Sin nvidia-smi, el lector cae a sysfs.
	r := &gpuReader{sysRoot: root, timeout: time.Second, lookPath: func(string) (string, error) { return "", errors.New("no") }}
	if got := r.Read(); len(got) != 2 {
		t.Fatalf("lector con sysfs: %+v", got)
	}
	// Sin nada: nil (el campo se omite).
	if got := readSysfsGPUs(t.TempDir()); got != nil {
		t.Fatalf("sin GPU: %+v", got)
	}
}
