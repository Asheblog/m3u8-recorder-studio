# Test TLS fixtures

`self-signed-cert.pem` / `self-signed-key.pem` are a **throwaway, self-signed**
key pair used only by `tests/tlsProbe.test.ts` to stand up an HTTPS
`/api/health` server whose certificate no OS trust store knows about.

- `CN=streamforge-test.local`, `SAN=DNS:localhost,IP:127.0.0.1`
- valid for 100 years so the test suite does not silently rot
- the private key is committed on purpose: it protects nothing, and a committed
  fixture keeps the suite hermetic (no `openssl` dependency at test time)

**Never** ship these files, or reuse this key, outside the test suite. If they
ever need regenerating:

```sh
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout self-signed-key.pem -out self-signed-cert.pem \
  -days 36500 -subj "/CN=streamforge-test.local" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"
```
