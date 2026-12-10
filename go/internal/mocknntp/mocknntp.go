// Package mocknntp is an in-process NNTP server for tests and the prototype
// benchmark. It serves articles built exactly like test/e2e.mjs builds them:
// =ybegin/=ypart headers, yEnc-encoded chunk with pcrc32 trailer, NNTP
// dot-stuffing. Prototype/test support only.
package mocknntp

import (
	"bufio"
	"bytes"
	"fmt"
	"hash/crc32"
	"net"
	"strings"

	"github.com/sarogithubacc/usenet-streamer/go/internal/yenc"
)

// BuildArticle builds one dot-stuffed wire article body (without the NNTP
// terminating ".\r\n") for part index of payload split at partSize.
func BuildArticle(payload []byte, name string, index, partSize int) []byte {
	begin := index * partSize
	end := min(begin+partSize, len(payload))
	chunk := payload[begin:end]
	total := (len(payload) + partSize - 1) / partSize
	head := fmt.Sprintf("=ybegin part=%d total=%d line=128 size=%d name=%s\r\n=ypart begin=%d end=%d\r\n",
		index+1, total, len(payload), name, begin+1, end)
	tail := fmt.Sprintf("\r\n=yend size=%d part=%d pcrc32=%08x\r\n",
		len(chunk), index+1, crc32.ChecksumIEEE(chunk))
	body := head + string(yenc.Encode(chunk, 128)) + tail
	// NNTP dot-stuffing.
	lines := strings.Split(body, "\r\n")
	for i, l := range lines {
		if strings.HasPrefix(l, ".") {
			lines[i] = "." + l
		}
	}
	return []byte(strings.Join(lines, "\r\n"))
}

// Server is a listening mock NNTP server. Call Close to stop it.
type Server struct {
	ln       net.Listener
	articles map[string][]byte
}

// Serve starts a mock server on 127.0.0.1 with an ephemeral port serving the
// given message-id -> wire body map.
func Serve(articles map[string][]byte) (*Server, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	s := &Server{ln: ln, articles: articles}
	go s.acceptLoop()
	return s, nil
}

// Addr returns the listen address ("127.0.0.1:port").
func (s *Server) Addr() string { return s.ln.Addr().String() }

// Close stops listening.
func (s *Server) Close() error { return s.ln.Close() }

func (s *Server) acceptLoop() {
	for {
		conn, err := s.ln.Accept()
		if err != nil {
			return
		}
		go s.handle(conn)
	}
}

func (s *Server) handle(conn net.Conn) {
	defer conn.Close()
	r := bufio.NewReader(conn)
	write := func(str string) bool {
		_, err := conn.Write([]byte(str))
		return err == nil
	}
	if !write("200 fake nntp ready\r\n") {
		return
	}
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		line = strings.TrimRight(line, "\r\n")
		cmd, arg := line, ""
		if sp := strings.IndexByte(line, ' '); sp >= 0 {
			cmd, arg = line[:sp], strings.TrimSpace(line[sp+1:])
		}
		switch strings.ToUpper(cmd) {
		case "AUTHINFO":
			if strings.HasPrefix(strings.ToUpper(arg), "USER") {
				write("381 pass?\r\n")
			} else {
				write("281 ok\r\n")
			}
		case "BODY", "STAT":
			id := strings.Trim(arg, "<>")
			article, ok := s.articles[id]
			if !ok {
				write("430 no such article\r\n")
			} else if strings.ToUpper(cmd) == "STAT" {
				write(fmt.Sprintf("223 0 <%s>\r\n", id))
			} else {
				write(fmt.Sprintf("222 0 <%s>\r\n", id))
				// Wire body already ends with CRLF.
				var buf bytes.Buffer
				buf.Write(article)
				buf.WriteString(".\r\n")
				if _, err := conn.Write(buf.Bytes()); err != nil {
					return
				}
			}
		case "QUIT":
			write("205 bye\r\n")
			return
		default:
			write("500 unknown\r\n")
		}
	}
}
