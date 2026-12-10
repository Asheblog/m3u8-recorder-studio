/**
 * Encrypted token vault.
 *
 * Refresh/access tokens are the only secrets the desktop client owns. They are
 * never written in plaintext:
 *
 * - Windows: Electron `safeStorage` uses the DPAPI machine+user key.
 * - macOS: Keychain. Linux: libsecret/kwallet.
 *
 * On disk we store only `safeStorage.encryptString()` output, base64-encoded, in
 * `userData/vault.json` with mode `0600`:
 *
 * ```jsonc
 * {
 *   "version": 1,
 *   "entries": {
 *     "<serverId>": { "accessToken": "<base64>", "refreshToken": "<base64>", "updatedAt": "…" }
 *   }
 * }
 * ```
 *
 * If the OS backend is unavailable (`safeStorage.isEncryptionAvailable()` is
 * false — e.g. a Linux box without a keyring) the vault degrades to
 * **memory-only**: tokens work for the current session, are reported to the
 * renderer through `secureStorageAvailable: false`, and are NEVER persisted.
 * Passwords are never stored by this module at all.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import { z } from 'zod';

export const VAULT_FILE_NAME = 'vault.json';

const VaultEntrySchema = z
  .object({
    accessToken: z.string().max(8192).nullable().default(null),
    refreshToken: z.string().max(8192).nullable().default(null),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type VaultEntry = z.infer<typeof VaultEntrySchema>;

const VaultFileSchema = z
  .object({
    version: z.literal(1).default(1),
    entries: z.record(z.string(), VaultEntrySchema).default({}),
  })
  .strict();
export type VaultFile = z.infer<typeof VaultFileSchema>;

export interface VaultTokenPair {
  accessToken: string | null;
  refreshToken: string | null;
}

export interface VaultStatus {
  /** `safeStorage.isEncryptionAvailable()` — false means memory-only mode. */
  secureStorageAvailable: boolean;
  /** `safeStorage.getSelectedStorageBackend()` (Linux) when available. */
  backend: string | null;
  /** Human readable warning for the renderer banner; `null` when secure. */
  warning: string | null;
  vaultPath: string;
}

export class VaultUnavailableError extends Error {
  public override readonly name = 'VaultUnavailableError';
}

/**
 * Per-server token vault backed by Electron `safeStorage`.
 *
 * All methods are synchronous file operations on a small JSON document; the
 * IPC layer wraps them in Promises.
 */
export class TokenVault {
  private readonly vaultPath: string;
  private readonly inMemory = new Map<string, VaultTokenPair>();
  private file: VaultFile;

  public constructor(userDataPath: string) {
    this.vaultPath = path.join(userDataPath, VAULT_FILE_NAME);
    this.file = this.readFile();
  }

  /* -- status ------------------------------------------------------------ */

  public isSecureStorageAvailable(): boolean {
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  public getBackend(): string | null {
    try {
      const backend = (safeStorage as unknown as { getSelectedStorageBackend?: () => string })
        .getSelectedStorageBackend;
      return typeof backend === 'function' ? backend.call(safeStorage) : null;
    } catch {
      return null;
    }
  }

  public getStatus(): VaultStatus {
    const secure = this.isSecureStorageAvailable();
    return {
      secureStorageAvailable: secure,
      backend: this.getBackend(),
      warning: secure
        ? null
        : 'The operating system did not provide encrypted storage for this app. Sign-in tokens will ' +
          'be kept in memory for this session only and will be cleared when StreamForge exits. ' +
          'Nothing is written to disk in plaintext.',
      vaultPath: this.vaultPath,
    };
  }

  /* -- read -------------------------------------------------------------- */

  /** Decrypt both tokens for `serverId`; missing entries yield `null`s. */
  public readTokens(serverId: string): VaultTokenPair {
    const entry = this.file.entries[serverId];

    if (!entry) {
      return this.inMemory.get(serverId) ?? { accessToken: null, refreshToken: null };
    }

    if (!this.isSecureStorageAvailable()) {
      // Ciphertext cannot be opened on this machine. Do not fall back to the
      // stored blob: it may belong to another user profile or OS install.
      return this.inMemory.get(serverId) ?? { accessToken: null, refreshToken: null };
    }

    return {
      accessToken: this.decrypt(entry.accessToken),
      refreshToken: this.decrypt(entry.refreshToken),
    };
  }

  /* -- write ------------------------------------------------------------- */

  /**
   * Persist (or clear, with `null`) the token pair for `serverId`.
   *
   * In memory-only mode the values are kept for this session and the call
   * resolves normally; `getStatus().secureStorageAvailable` tells the renderer
   * that they are not durable.
   */
  public writeTokens(serverId: string, tokens: VaultTokenPair): VaultStatus {
    const normalized: VaultTokenPair = {
      accessToken: tokens.accessToken?.trim() || null,
      refreshToken: tokens.refreshToken?.trim() || null,
    };

    this.inMemory.set(serverId, normalized);

    if (!this.isSecureStorageAvailable()) {
      return this.getStatus();
    }

    const now = new Date().toISOString();
    const isCleared = normalized.accessToken === null && normalized.refreshToken === null;

    if (isCleared) {
      delete this.file.entries[serverId];
    } else {
      this.file.entries[serverId] = VaultEntrySchema.parse({
        accessToken: this.encrypt(normalized.accessToken),
        refreshToken: this.encrypt(normalized.refreshToken),
        updatedAt: now,
      });
    }

    this.persist();
    return this.getStatus();
  }

  /** Drop a profile's tokens from memory and from `vault.json`. */
  public clear(serverId: string): void {
    this.inMemory.delete(serverId);
    if (this.file.entries[serverId]) {
      delete this.file.entries[serverId];
      this.persist();
    }
  }

  /** Forget every token (used by "sign out everywhere" / profile reset). */
  public clearAll(): void {
    this.inMemory.clear();
    this.file = { version: 1, entries: {} };
    this.persist();
  }

  /** Remove vault entries whose profile no longer exists. */
  public prune(knownServerIds: readonly string[]): void {
    const keep = new Set(knownServerIds);
    let changed = false;

    for (const serverId of Object.keys(this.file.entries)) {
      if (!keep.has(serverId)) {
        delete this.file.entries[serverId];
        changed = true;
      }
    }
    for (const serverId of [...this.inMemory.keys()]) {
      if (!keep.has(serverId)) {
        this.inMemory.delete(serverId);
        changed = true;
      }
    }

    if (changed) this.persist();
  }

  /* -- internals --------------------------------------------------------- */

  private encrypt(value: string | null): string | null {
    if (value === null) return null;
    try {
      return safeStorage.encryptString(value).toString('base64');
    } catch (error) {
      // Never fall back to plaintext: keep it in memory and tell the truth.
      this.inMemory.set('__encrypt_failed__', { accessToken: null, refreshToken: null });
      throw new VaultUnavailableError(
        `Failed to encrypt a token with the OS secure storage: ${
          error instanceof Error ? error.message : String(error)
        }. The token was NOT written to disk.`,
      );
    }
  }

  private decrypt(value: string | null): string | null {
    if (value === null) return null;
    try {
      return safeStorage.decryptString(Buffer.from(value, 'base64'));
    } catch {
      // Corrupt or foreign-key ciphertext: treat as absent instead of crashing.
      return null;
    }
  }

  private readFile(): VaultFile {
    try {
      if (!existsSync(this.vaultPath)) return { version: 1, entries: {} };
      const raw = readFileSync(this.vaultPath, 'utf8');
      if (raw.trim().length === 0) return { version: 1, entries: {} };

      const parsed = VaultFileSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        this.quarantine();
        return { version: 1, entries: {} };
      }
      return parsed.data;
    } catch {
      return { version: 1, entries: {} };
    }
  }

  private persist(): void {
    if (!this.isSecureStorageAvailable()) return;

    try {
      mkdirSync(path.dirname(this.vaultPath), { recursive: true });
      const tmpPath = `${this.vaultPath}.tmp-${process.pid}`;
      writeFileSync(tmpPath, `${JSON.stringify(this.file, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(tmpPath, this.vaultPath);
    } catch {
      // Disk failure must not lose the in-memory session tokens.
    }
  }

  private quarantine(): void {
    try {
      renameSync(this.vaultPath, `${this.vaultPath}.corrupt-${Date.now()}`);
    } catch {
      /* ignore */
    }
  }
}
