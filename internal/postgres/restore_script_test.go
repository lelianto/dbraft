package postgres

import (
	"strings"
	"testing"
)

func TestRestoreScriptMakesPreamblePortable(t *testing.T) {
	const preamble = "--\n-- PostgreSQL database dump\n--\n\n\\restrict token\n\nSET statement_timeout = 0;\nSET lock_timeout = 0;\n"
	const body = "SET client_encoding = 'UTF8';\nCOPY public.t (v) FROM stdin;\nSET transaction_timeout = 0;\n\\.\n"
	for name, test := range map[string]struct{ in, want string }{
		"pg_restore 17 and newer": {preamble + transactionTimeoutSetting + body, preamble + portableTransactionTimeout + body},
		// Archived rows that look like the setting must survive byte for byte.
		"pg_restore 16 and older": {
			preamble + "SELECT pg_catalog.set_config('search_path', '', false);\n" + body,
			preamble + "SELECT pg_catalog.set_config('search_path', '', false);\n" + body,
		},
		"no final newline": {"SET lock_timeout = 0;", "SET lock_timeout = 0;"},
		"empty":            {"", ""},
	} {
		t.Run(name, func(t *testing.T) {
			for _, size := range []int{1, 7, 4096} {
				var out strings.Builder
				script := &restoreScript{out: &out}
				for in := test.in; in != ""; {
					n := min(size, len(in))
					if written, err := script.Write([]byte(in[:n])); err != nil || written != n {
						t.Fatalf("Write returned %d, %v", written, err)
					}
					in = in[n:]
				}
				if err := script.flush(); err != nil {
					t.Fatal(err)
				}
				if out.String() != test.want {
					t.Fatalf("chunk size %d:\ngot  %q\nwant %q", size, out.String(), test.want)
				}
			}
		})
	}
}
