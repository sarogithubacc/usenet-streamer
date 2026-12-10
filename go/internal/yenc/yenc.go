// Package yenc is a pure-Go implementation of the yEnc operations the
// streamer hot path needs: decoding one article body (header parse, raw slice
// decode with NNTP dot-unstuffing, =yend size/pcrc32 verification), mirroring
// src/usenet/pool/yenc.ts decodeArticle. Encode exists for tests and the
// in-process mock server; it mirrors node-yencode's escaping rules.
package yenc

import (
	"bytes"
	"errors"
	"hash/crc32"
	"strconv"
	"strings"
)

var (
	ErrNoStart       = errors.New("yEnc decode failed: no_start_found")
	ErrNoEnd         = errors.New("yEnc decode failed: no_end_found")
	ErrDstTooSmall   = errors.New("yEnc decode failed: destination buffer too small")
	ErrTruncatedEsc  = errors.New("yEnc decode failed: truncated escape at end of data")
	ErrSizeMismatch  = errors.New("yEnc decode failed: size_mismatch")
	ErrCrcMismatch   = errors.New("yEnc decode failed: crc_mismatch")
	ErrRangeMismatch = errors.New("yEnc decode failed: size_mismatch (=ypart span)")
	ErrBadHeaderInt  = errors.New("yEnc decode failed: bad numeric header field")
)

// Article is one decoded yEnc article (a single part of a file).
type Article struct {
	// Body views the caller-provided destination buffer passed to
	// DecodeArticle; it is only valid until that buffer is reused.
	Body     []byte
	Begin    int64 // 0-based inclusive offset in the file, -1 when unknown
	End      int64 // 0-based exclusive offset in the file, -1 when unknown
	FileSize int64 // =ybegin size=, -1 when absent
	Part     int   // =ybegin part=, 0 when absent
	Name     string
}

// Decode decodes a raw yEnc data slice (line breaks are CRLF, lines may be
// NNTP dot-stuffed) into dst and returns the number of bytes written.
// Mirrors node-yencode decodeTo(data, dst, true).
func Decode(dst, src []byte) (int, error) {
	n := 0
	lineStart := true
	for i := 0; i < len(src); {
		if lineStart && src[i] == '.' {
			// NNTP dot-unstuffing: drop one '.' at the start of a line.
			i++
			lineStart = false
			continue
		}
		// Bulk-transform the run up to the next special byte.
		j := bytes.IndexAny(src[i:], "\r\n=")
		var chunk []byte
		if j < 0 {
			chunk = src[i:]
			i = len(src)
		} else {
			chunk = src[i : i+j]
			i += j
		}
		if len(chunk) > 0 {
			if n+len(chunk) > len(dst) {
				return n, ErrDstTooSmall
			}
			for _, c := range chunk {
				dst[n] = c - 42
				n++
			}
			lineStart = false
		}
		if i >= len(src) {
			break
		}
		switch src[i] {
		case '\r':
			if i+1 < len(src) && src[i+1] == '\n' {
				i += 2
			} else {
				i++
			}
			lineStart = true
		case '\n':
			i++
			lineStart = true
		case '=':
			if i+1 >= len(src) {
				return n, ErrTruncatedEsc
			}
			if n >= len(dst) {
				return n, ErrDstTooSmall
			}
			dst[n] = src[i+1] - 42 - 64
			n++
			i += 2
			lineStart = false
		}
	}
	return n, nil
}

func criticalPlain(b byte) bool {
	// Plain bytes whose encoded form is critical and must be escaped, per
	// node-yencode's encoder tables (encoded values 0, 9, 10, 13, 32, 61 and
	// the line-start '.' case 4).
	switch b {
	case 214, 227, 224, 19, 223, 246, 4:
		return true
	}
	return false
}

// Encode encodes src as yEnc data with the given line size (no trailing
// CRLF), mirroring node-yencode encode(). Used by tests and the mock server.
func Encode(src []byte, lineSize int) []byte {
	if lineSize <= 0 {
		lineSize = 128
	}
	out := make([]byte, 0, len(src)+len(src)/64+2)
	col := 0
	for _, b := range src {
		e := b + 42
		var tok [2]byte
		nt := 1
		tok[0] = e
		if criticalPlain(b) {
			tok[0] = '='
			tok[1] = e + 64
			nt = 2
		}
		if col > 0 && col+nt > lineSize {
			out = append(out, '\r', '\n')
			col = 0
		}
		out = append(out, tok[:nt]...)
		col += nt
	}
	return out
}

func parseField(line, key string) (string, bool) {
	// Fields are space-separated "key=value" after the first token.
	i := strings.Index(line, key+"=")
	if i < 0 {
		return "", false
	}
	rest := line[i+len(key)+1:]
	if j := strings.IndexByte(rest, ' '); j >= 0 {
		rest = rest[:j]
	}
	return rest, true
}

func parseIntField(line, key string) (int64, bool, error) {
	s, ok := parseField(line, key)
	if !ok {
		return 0, false, nil
	}
	v, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return 0, true, ErrBadHeaderInt
	}
	return v, true, nil
}

// DecodeArticle decodes a complete raw article body (still dot-stuffed, as
// returned by the NNTP buffered-body path) into dst, mirroring decodeArticle
// in yenc.ts: header lines (=ybegin/=ypart), data slice up to the trailing
// CRLF =yend, dot-unstuffing decode, and =yend size=/pcrc32= verification.
func DecodeArticle(raw, dst []byte) (Article, error) {
	res := Article{Begin: -1, End: -1, FileSize: -1}

	pos := -1
	if bytes.HasPrefix(raw, []byte("=ybegin")) {
		pos = 0
	} else if idx := bytes.Index(raw, []byte("\r\n=ybegin")); idx >= 0 {
		pos = idx + 2
	}
	if pos < 0 {
		return res, ErrNoStart
	}

	first := true
	for pos < len(raw) && raw[pos] == '=' && pos+1 < len(raw) && raw[pos+1] == 'y' {
		var line []byte
		next := len(raw)
		if eol := bytes.IndexByte(raw[pos:], '\n'); eol >= 0 {
			line = raw[pos : pos+eol]
			next = pos + eol + 1
		} else {
			line = raw[pos:]
		}
		s := strings.TrimSuffix(string(line), "\r")
		if first {
			if v, ok, err := parseIntField(s, "size"); err != nil {
				return res, err
			} else if ok {
				res.FileSize = v
			}
			if v, ok, err := parseIntField(s, "part"); err != nil {
				return res, err
			} else if ok {
				res.Part = int(v)
			}
			if name, ok := parseField(s, "name"); ok {
				res.Name = name
			}
			first = false
		} else if strings.HasPrefix(s, "=ypart ") {
			begin, okB, err := parseIntField(s, "begin")
			if err != nil {
				return res, err
			}
			end, okE, err := parseIntField(s, "end")
			if err != nil {
				return res, err
			}
			if okB && okE {
				// =ypart begin/end are 1-based inclusive.
				res.Begin = begin - 1
				res.End = end
			}
		}
		pos = next
	}

	dataEnd := bytes.LastIndex(raw, []byte("\r\n=yend"))
	if dataEnd < 0 || dataEnd < pos {
		return res, ErrNoEnd
	}

	n, err := Decode(dst, raw[pos:dataEnd])
	if err != nil {
		return res, err
	}
	res.Body = dst[:n]

	if res.Begin >= 0 && res.End-res.Begin != int64(n) {
		return res, ErrRangeMismatch
	}

	// Verify the =yend trailer: pcrc32 when present, else size=.
	at := dataEnd + 2
	lineEnd := bytes.IndexByte(raw[at:], '\n')
	var tail string
	if lineEnd >= 0 {
		tail = strings.TrimSuffix(string(raw[at:at+lineEnd]), "\r")
	} else {
		tail = string(raw[at:])
	}
	if hexv, ok := parseField(tail, "pcrc32"); ok {
		want, err := strconv.ParseUint(hexv, 16, 32)
		if err != nil {
			return res, ErrBadHeaderInt
		}
		if uint64(crc32.ChecksumIEEE(res.Body)) != want {
			return res, ErrCrcMismatch
		}
	} else if v, ok, err := parseIntField(tail, "size"); err != nil {
		return res, err
	} else if ok && v != int64(n) {
		return res, ErrSizeMismatch
	}
	return res, nil
}
