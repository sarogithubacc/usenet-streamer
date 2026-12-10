package engineclient

import "testing"

func TestProviderURL(t *testing.T) {
	cases := []struct {
		p    Provider
		want string
	}{
		{Provider{Host: "news.example.com", Port: 119, TLS: false, Username: "u@x.com", Password: "p:ss/word", MaxConnections: 20, Priority: 1},
			"nntp://u%40x.com:p%3Ass%2Fword@news.example.com:119/20?priority=1"},
		{Provider{Host: "2001:db8::1", Port: 563, TLS: true, MaxConnections: 0, Priority: 0},
			"nntps://[2001:db8::1]:563/1?priority=0"},
		{Provider{Host: "h", Port: 563, TLS: true, Username: "u", MaxConnections: 99999, Priority: -1},
			"nntps://u@h:563/4096?priority=0"},
	}
	for _, tc := range cases {
		if got := tc.p.URL(); got != tc.want {
			t.Errorf("URL() = %q, want %q", got, tc.want)
		}
	}
}
