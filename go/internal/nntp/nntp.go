// Package nntp is a minimal NNTP client for the Go rewrite prototype: dial,
// optional AUTHINFO, and buffered BODY fetch returning the raw (still
// dot-stuffed) article body, like the Node engine's buffered body path. No
// pipelining yet — the prototype gate measures sequential fetch + decode.
package nntp

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
	"time"
)

// ErrNotFound is returned when the server answers 430 for a BODY.
var ErrNotFound = errors.New("nntp: article not found (430)")

// Client is one NNTP connection. Not safe for concurrent use.
type Client struct {
	conn    net.Conn
	r       *bufio.Reader
	timeout time.Duration
}

// Dial connects to addr ("host:port"), reads the greeting, and authenticates
// when user is non-empty.
func Dial(addr, user, pass string, timeout time.Duration) (*Client, error) {
	return dial(addr, user, pass, timeout, nil)
}

// DialTLS is Dial over implicit TLS (port 563 providers). A nil cfg uses
// system roots with the dial host as ServerName.
func DialTLS(addr, user, pass string, timeout time.Duration, cfg *tls.Config) (*Client, error) {
	if cfg == nil {
		host, _, _ := net.SplitHostPort(addr)
		cfg = &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}
	}
	return dial(addr, user, pass, timeout, cfg)
}

func dial(addr, user, pass string, timeout time.Duration, tlsCfg *tls.Config) (*Client, error) {
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	var conn net.Conn
	var err error
	if tlsCfg != nil {
		d := &net.Dialer{Timeout: timeout}
		conn, err = tls.DialWithDialer(d, "tcp", addr, tlsCfg)
	} else {
		conn, err = net.DialTimeout("tcp", addr, timeout)
	}
	if err != nil {
		return nil, err
	}
	c := &Client{conn: conn, r: bufio.NewReaderSize(conn, 256<<10), timeout: timeout}
	if err := c.setDeadline(); err != nil {
		conn.Close()
		return nil, err
	}
	greeting, err := c.readLine()
	if err != nil {
		conn.Close()
		return nil, err
	}
	if code := statusCode(greeting); code < 200 || code >= 300 {
		conn.Close()
		return nil, fmt.Errorf("nntp: unexpected greeting: %s", strings.TrimSpace(greeting))
	}
	if user != "" {
		resp, err := c.command("AUTHINFO USER " + user)
		if err != nil {
			conn.Close()
			return nil, err
		}
		if code := statusCode(resp); code == 381 {
			resp, err = c.command("AUTHINFO PASS " + pass)
			if err != nil {
				conn.Close()
				return nil, err
			}
			if statusCode(resp) != 281 {
				conn.Close()
				return nil, fmt.Errorf("nntp: auth rejected: %s", strings.TrimSpace(resp))
			}
		} else if code != 281 {
			conn.Close()
			return nil, fmt.Errorf("nntp: auth user rejected: %s", strings.TrimSpace(resp))
		}
	}
	return c, nil
}

func (c *Client) setDeadline() error {
	return c.conn.SetDeadline(time.Now().Add(c.timeout))
}

// Close closes the connection without QUIT (prototype).
func (c *Client) Close() error { return c.conn.Close() }

func (c *Client) readLine() (string, error) {
	line, err := c.r.ReadString('\n')
	if err != nil {
		return "", err
	}
	return line, nil
}

func (c *Client) command(line string) (string, error) {
	if err := c.setDeadline(); err != nil {
		return "", err
	}
	if _, err := c.conn.Write([]byte(line + "\r\n")); err != nil {
		return "", err
	}
	return c.readLine()
}

// Stat reports whether an article exists (223 present, 430/423 absent).
func (c *Client) Stat(messageID string) (bool, error) {
	resp, err := c.command("STAT <" + messageID + ">")
	if err != nil {
		return false, err
	}
	switch code := statusCode(resp); code {
	case 223:
		return true, nil
	case 430, 423:
		return false, nil
	default:
		return false, fmt.Errorf("nntp: STAT failed: %s", strings.TrimSpace(resp))
	}
}

// Body fetches one article by message-id (without <>). The returned bytes are
// the raw wire body: header lines and dot-stuffed data, terminator excluded.
func (c *Client) Body(messageID string) ([]byte, error) {
	if err := c.setDeadline(); err != nil {
		return nil, err
	}
	if _, err := c.conn.Write([]byte("BODY <" + messageID + ">\r\n")); err != nil {
		return nil, err
	}
	status, err := c.readLine()
	if err != nil {
		return nil, err
	}
	switch code := statusCode(status); {
	case code == 430:
		return nil, ErrNotFound
	case code != 222:
		return nil, fmt.Errorf("nntp: BODY failed: %s", strings.TrimSpace(status))
	}
	var buf bytes.Buffer
	for {
		line, err := c.r.ReadBytes('\n')
		if len(line) > 0 {
			if string(line) == ".\r\n" || string(line) == ".\n" {
				break
			}
			buf.Write(line)
		}
		if err != nil {
			return nil, err
		}
	}
	return buf.Bytes(), nil
}

func statusCode(line string) int {
	if len(line) < 3 {
		return 0
	}
	code, err := strconv.Atoi(line[:3])
	if err != nil {
		return 0
	}
	return code
}
