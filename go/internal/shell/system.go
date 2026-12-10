package shell

import (
	"encoding/json"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// SystemStats mirrors src/system-stats.ts shapes for /api/stats.
type SystemStats struct {
	CPU struct {
		SystemPercent  float64 `json:"systemPercent"`
		ProcessPercent float64 `json:"processPercent"`
		Cores          int     `json:"cores"`
		Load1          float64 `json:"load1"`
		Load5          float64 `json:"load5"`
		Load15         float64 `json:"load15"`
	} `json:"cpu"`
	Memory struct {
		Total int64 `json:"total"`
		Free  int64 `json:"free"`
		Used  int64 `json:"used"`
	} `json:"memory"`
	Process struct {
		RSS       int64 `json:"rss"`
		HeapUsed  int64 `json:"heapUsed"`
		HeapTotal int64 `json:"heapTotal"`
		UptimeSec int64 `json:"uptimeSec"`
		PID       int   `json:"pid"`
	} `json:"process"`
}

// VersionInfo mirrors TS versionInfo (node field carries the Go version).
type VersionInfo struct {
	App      string `json:"app"`
	Node     string `json:"node"`
	Platform string `json:"platform"`
	Arch     string `json:"arch"`
}

// SystemSampler samples /proc CPU like the TS 2s interval sampler.
type SystemSampler struct {
	mu          sync.Mutex
	sysPct      float64
	procPct     float64
	lastIdle    int64
	lastTotal   int64
	lastProcSec float64
	lastAt      time.Time
	startedAt   time.Time

	versionOnce sync.Once
	version     VersionInfo
}

func NewSystemSampler() *SystemSampler {
	s := &SystemSampler{startedAt: time.Now()}
	s.lastIdle, s.lastTotal = readCPUTimes()
	s.lastProcSec = procCPUSeconds()
	s.lastAt = time.Now()
	go func() {
		t := time.NewTicker(2 * time.Second)
		defer t.Stop()
		for range t.C {
			s.sample()
		}
	}()
	return s
}

func readCPUTimes() (idle, total int64) {
	raw, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0, 0
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.HasPrefix(line, "cpu ") {
			continue
		}
		fields := strings.Fields(line)
		// user nice system idle iowait irq softirq steal [guest guest_nice]
		vals := make([]int64, 0, len(fields)-1)
		for _, f := range fields[1:] {
			v, _ := strconv.ParseInt(f, 10, 64)
			vals = append(vals, v)
			total += v
		}
		if len(vals) > 4 {
			idle = vals[3] + vals[4]
		} else if len(vals) > 3 {
			idle = vals[3]
		}
		return idle, total
	}
	return 0, 0
}

func procCPUSeconds() float64 {
	raw, err := os.ReadFile("/proc/self/stat")
	if err != nil {
		return 0
	}
	s := string(raw)
	end := strings.LastIndex(s, ")")
	if end < 0 {
		return 0
	}
	fields := strings.Fields(s[end+1:])
	// fields[0]=state(3); utime(14)=fields[11], stime(15)=fields[12].
	if len(fields) < 13 {
		return 0
	}
	utime, _ := strconv.ParseFloat(fields[11], 64)
	stime, _ := strconv.ParseFloat(fields[12], 64)
	return (utime + stime) / 100.0 // USER_HZ=100 on Linux
}

func (s *SystemSampler) sample() {
	now := time.Now()
	idle, total := readCPUTimes()
	procSec := procCPUSeconds()
	s.mu.Lock()
	defer s.mu.Unlock()
	if dt := total - s.lastTotal; dt > 0 {
		used := 1 - float64(idle-s.lastIdle)/float64(dt)
		if used < 0 {
			used = 0
		}
		if used > 1 {
			used = 1
		}
		s.sysPct = used * 100
	}
	if elapsed := now.Sub(s.lastAt).Seconds(); elapsed > 0 {
		s.procPct = (procSec - s.lastProcSec) / elapsed * 100
	}
	s.lastIdle, s.lastTotal, s.lastProcSec, s.lastAt = idle, total, procSec, now
}

func round1(v float64) float64 { return float64(int(v*10+0.5)) / 10 }
func round2(v float64) float64 { return float64(int(v*100+0.5)) / 100 }

// Stats returns the latest sample plus fresh memory/uptime readings.
func (s *SystemSampler) Stats() SystemStats {
	var out SystemStats
	s.mu.Lock()
	out.CPU.SystemPercent = round1(s.sysPct)
	out.CPU.ProcessPercent = round1(s.procPct)
	s.mu.Unlock()
	out.CPU.Cores = runtime.NumCPU()
	if vals := readLoadAvg(); len(vals) == 3 {
		out.CPU.Load1, out.CPU.Load5, out.CPU.Load15 = round2(vals[0]), round2(vals[1]), round2(vals[2])
	}
	total, free := readMemInfo()
	out.Memory.Total = total
	out.Memory.Free = free
	out.Memory.Used = total - free
	rss := procRSS()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	out.Process.RSS = rss
	out.Process.HeapUsed = int64(ms.Alloc)
	out.Process.HeapTotal = int64(ms.Sys)
	out.Process.UptimeSec = int64(time.Since(s.startedAt).Seconds())
	out.Process.PID = os.Getpid()
	return out
}

func readLoadAvg() []float64 {
	raw, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return nil
	}
	fields := strings.Fields(string(raw))
	out := make([]float64, 0, 3)
	for i := 0; i < 3 && i < len(fields); i++ {
		v, _ := strconv.ParseFloat(fields[i], 64)
		out = append(out, v)
	}
	return out
}

func readMemInfo() (total, available int64) {
	raw, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0, 0
	}
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		v, _ := strconv.ParseInt(fields[1], 10, 64)
		v *= 1024
		switch fields[0] {
		case "MemTotal:":
			total = v
		case "MemAvailable:":
			available = v
		}
	}
	return total, available
}

func procRSS() int64 {
	raw, err := os.ReadFile("/proc/self/stat")
	if err != nil {
		return 0
	}
	s := string(raw)
	end := strings.LastIndex(s, ")")
	if end < 0 {
		return 0
	}
	fields := strings.Fields(s[end+1:])
	// rss is overall field 24 -> fields[21] after comm.
	if len(fields) < 22 {
		return 0
	}
	pages, _ := strconv.ParseInt(fields[21], 10, 64)
	return pages * int64(os.Getpagesize())
}

// Version returns cached app/runtime identity (app version from package.json
// in cwd when present, like TS).
func (s *SystemSampler) Version() VersionInfo {
	s.versionOnce.Do(func() {
		app := "0.0.0"
		for _, p := range []string{"package.json", "/app/package.json"} {
			raw, err := os.ReadFile(p)
			if err != nil {
				continue
			}
			var pkg struct {
				Version string `json:"version"`
			}
			if json.Unmarshal(raw, &pkg) == nil && pkg.Version != "" {
				app = pkg.Version
				break
			}
		}
		s.version = VersionInfo{App: app, Node: runtime.Version(), Platform: runtime.GOOS, Arch: runtime.GOARCH}
	})
	return s.version
}
