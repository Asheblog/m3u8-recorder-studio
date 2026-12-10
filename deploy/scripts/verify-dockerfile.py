import re
import sys

src = open('Dockerfile', encoding='utf-8').read()

required = [
    'FROM node:22-bookworm-slim AS builder',
    'FROM debian:bookworm-slim AS downloader',
    'FROM node:22-bookworm-slim AS runtime',
    'ARG TARGETARCH',
    'corepack prepare pnpm@8.15.0 --activate',
    'pnpm install --frozen-lockfile',
    'pnpm deploy --filter=@m3u8-studio/server --prod /prod/server',
    'sha256sum -c',
    'USER node',
    'EXPOSE 3000',
    'HEALTHCHECK',
    'ENTRYPOINT',
    'CMD ["node", "dist/index.js"]',
    '2ebcd450594a08c0de0bcd502a80c5d3f89a702a0fa6604199527bb8d6eee4db',
    '17f3c2c2372cbb859bf42e77bf59f7a049e5642fc4f6d234195e70bbea178299',
]

missing = [token for token in required if token not in src]
if missing:
    print('MISSING TOKENS:')
    for token in missing:
        print('  -', token)
    sys.exit(1)

# A SHA256 mismatch must abort the build: no `|| true` on the verification line.
if re.search(r'sha256sum\s+-c[^;\n]*\|\|\s*true', src):
    print('FAIL: sha256sum -c is tolerant of failure')
    sys.exit(1)

# The unverified `|| true` is only allowed on the informational --version probe.
for line in src.splitlines():
    if '|| true' in line and '--version' not in line:
        print('FAIL: unexpected error tolerance:', line.strip())
        sys.exit(1)

if re.search(r'^\s*shell:\s*true', src, re.M):
    print('FAIL: shell enabled')
    sys.exit(1)

stages = re.findall(r'^FROM\s+(\S+)\s+AS\s+(\w+)', src, re.M)
print('stages:', stages)

print('final instruction:', [l for l in src.strip().splitlines() if l.strip()][-1])
print('Dockerfile structural validation: PASS')
