# M3U8 Recorder Studio

Monorepo for the M3U8 Recorder Studio suite: HTTP/WebSocket API server, web UI and
desktop client, all sharing one validation contract.

## Workspace layout

```
m3u8-recorder-studio/
├── apps/
│   ├── server/src      # API + task runner (not yet implemented)
│   ├── web/src         # browser UI (not yet implemented)
│   └── desktop/src     # Electron/Tauri client (not yet implemented)
├── packages/
│   └── shared/         # @m3u8-studio/shared — schemas, types, utilities
├── package.json        # pnpm workspace root, orchestration scripts
├── pnpm-workspace.yaml # packages/* + apps/*
├── tsconfig.base.json  # shared strict compiler options
└── eslint.config.mjs   # ESLint 9 flat config
```

## Toolchain

| Tool | Version |
| ---- | ------- |
| Node | `>=20.0.0` (developed on 22.x) |
| pnpm | `8.15.0` (pinned via `packageManager`) |
| TypeScript | `^5.7.2` |

## Scripts

All scripts fan out through `pnpm -r --if-present`, so a member package is only
visited when it actually defines the script.

```bash
pnpm install      # install the whole workspace
pnpm dev          # run every package's dev task
pnpm build        # build every package
pnpm test         # run every package's tests
pnpm lint         # lint every package
pnpm typecheck    # type-check every package
```

Scoped to the shared contract package:

```bash
pnpm --filter @m3u8-studio/shared build
pnpm --filter @m3u8-studio/shared test
pnpm --filter @m3u8-studio/shared typecheck
```

## `@m3u8-studio/shared`

The single source of truth for every payload that crosses a trust boundary.

### Compiler strictness

`tsconfig.base.json` enables `strict`, `noUncheckedIndexedAccess`,
`noImplicitOverride`, `noFallthroughCasesInSwitch`, `noUnusedLocals`,
`noUnusedParameters`, `isolatedModules` and `verbatimModuleSyntax`.
Target `ES2022`, `module`/`moduleResolution` `ESNext`/`Bundler`, declarations and
declaration maps on.

### Schema modules

| Module | Exports |
| ------ | ------- |
| `schemas/common.ts` | `IdSchema`, `IsoDateTimeSchema`, `BytesSchema`, `LabelSchema`, `DescriptionSchema` |
| `schemas/auth.ts` | `UserRoleSchema`, `UserStatusSchema`, `LoginRequestSchema`, `RegisterRequestSchema`, `AuthUserSchema`, `AuthTokensResponseSchema`, `UserGroupSchema`, `CreateGroupSchema`, `UpdateGroupSchema`, `AdminCreateUserSchema`, `AdminUpdateUserSchema`, `StorageQuotaSchema` |
| `schemas/recording.ts` | `TaskStatusSchema`, `MuxFormatSchema`, `HttpUrlSchema`, `RecordingOptionsSchema`, `PartialRecordingOptionsSchema`, `CreateTaskSchema`, `BatchCreateTasksSchema`, `TaskRecordSchema`, `TaskGroupSchema`, `TaskPresetSchema` (+ create/update variants) |
| `schemas/iptv.ts` | `IptvSourceSchema`, `CreateIptvSourceSchema`, `UpdateIptvSourceSchema`, `IptvChannelSchema`, `GroupIptvAccessSchema`, `UpdateGroupIptvAccessSchema` |
| `schemas/files.ts` | `MediaFileSchema`, `StorageUsageSchema`, `DownloadTicketResponseSchema` |
| `schemas/settings.ts` | `SystemSettingsSchema`, `UpdateSystemSettingsSchema`, `HealthResponseSchema`, `AuditLogSchema` |
| `schemas/ws.ts` | `WsClientMessageSchema`, `WsServerMessageSchema` and every message variant |

Every schema has a matching inferred type with the same name minus `Schema`.

### Security invariants

These are enforced by tests in `packages/shared/tests/`.

1. **`RecordingOptionsSchema` is a strict allow-list.** It is `.strict()`, so any
   unregistered key — notably `ffmpeg-binary-path`, `save-dir`, `tmp-dir` — fails
   validation with `unrecognized_keys`. Only these fields are accepted:

   `saveName`, `threadCount` (1..32), `downloadRetryCount` (0..20),
   `maxSpeed` (`10M`/`500K`/`1.5G`), `muxFormat` (`mp4`/`mkv`/`ts`),
   `liveRealTimeMerge`, `liveKeepSegments`, `liveRecordLimit` (`HH:MM:SS` or
   seconds), `headers`, `customProxy`, `adKeyword` (≤200), `autoSelect`.

2. **`HttpUrlSchema` allows only `http:` / `https:`.** `file:`, `ftp:`,
   `javascript:`, `data:`, protocol-relative and whitespace/CRLF-bearing URLs are
   rejected. URLs are validated *before* any child process sees them.

3. **Header injection is blocked at the type level.** `HeaderNameSchema` is an
   RFC 7230 token; `HeaderValueSchema` rejects CR, LF, NUL and control
   characters, so `headers` can never smuggle a second header.

4. **`process_input` is gone.** `WsClientMessageSchema` accepts only `ping`,
   `subscribe` and `unsubscribe`. There is no way to write bytes to a running
   process' stdin over the socket. `REMOVED_WS_CLIENT_MESSAGE_TYPES` records the
   removal for auditing.

5. **`sanitizeFileName` defeats path traversal.** It strips `/`, `\`, `..`,
   control characters, Windows-reserved characters (`< > : " | ? *`) and
   Windows device names (`CON`, `NUL`, `COM1`, …), trims trailing dots/spaces,
   caps the length while preserving the extension, and falls back to
   `'recording'` when nothing usable remains.

6. **Secrets are masked in logs.** `maskUrl` strips userinfo and masks secret
   query parameters; `maskLogLine` additionally masks JWTs, `Bearer`/`Basic`
   credentials and `key=value` assignments, and collapses CRLF.

### Utilities

| Function | Purpose |
| -------- | ------- |
| `formatBytes(n, digits?)` | binary byte formatting, `1536` → `1.5 KB` |
| `formatDuration(seconds)` | `3661` → `01:01:01` |
| `maskUrl(url)` | mask userinfo and secret query params |
| `maskLogLine(line)` | mask credentials/JWTs inside a log line |
| `sanitizeFileName(name, opts?)` | filesystem-safe single path segment |
| `stripAnsi(text)` | remove ANSI escapes and control characters |
| `toSingleLine(text, max?)` | collapse to one trimmed log line |

## Status

- [x] Monorepo root (pnpm workspace, strict TS base, ESLint 9 flat config)
- [x] `@m3u8-studio/shared` schemas, types, utilities + 55 passing tests
- [ ] `apps/server`
- [ ] `apps/web`
- [ ] `apps/desktop`

## License

MIT © 2026 Asheblog — see [LICENSE](./LICENSE).
