/* global require, __dirname, console, process --
 * This file is executed directly by the Electron runtime (CommonJS), so these
 * Node globals are the whole point. */
/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Electron runtime smoke test (not part of the Vitest suite).
 *
 * Run with:  npx electron scripts/smoke-electron.cjs
 *
 * Exercises what a plain Node test cannot: the real `safeStorage` backend
 * (Windows DPAPI), the compiled main bundle, and the preload bridge contract.
 * Exits non-zero on the first failed assertion so CI can gate on it.
 */
const assert = require('node:assert');
const path = require('node:path');
const os = require('node:os');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { app, safeStorage } = require('electron');

const repoRoot = path.resolve(__dirname, '..');
const failures = [];

function check(label, fn) {
  try {
    fn();
    console.log(`  ok   ${label}`);
  } catch (error) {
    failures.push(`${label}: ${error.message}`);
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

/**
 * Fail fast (and exit) instead of leaving Electron's event loop alive forever.
 * Without this an unhandled error would make the script hang until the CI
 * timeout, which is far harder to diagnose than a clear message.
 */
function abort(message) {
  console.error(`[smoke] ${message}`);
  app.exit(1);
}

process.on('uncaughtException', (error) => abort(`uncaught: ${error.message}`));
process.on('unhandledRejection', (error) => abort(`unhandled: ${error?.message ?? error}`));

app.whenReady().then(() => {
  console.log('[smoke] electron', process.versions.electron, 'on', process.platform);

  // The compiled bundles must exist before anything else is meaningful; the
  // npm script (`pnpm smoke:electron`) runs `tsc` first.
  const distDir = path.join(repoRoot, 'dist');
  if (!existsSync(path.join(distDir, 'main.js'))) {
    abort(`dist/ is missing — run "npx tsc -p tsconfig.json" first (or use: pnpm smoke:electron).`);
    return;
  }

  /* -- 1. safeStorage (DPAPI on Windows) ---------------------------------- */
  console.log('\n[1] safeStorage backend');
  const available = safeStorage.isEncryptionAvailable();
  console.log(`  isEncryptionAvailable = ${available}`);
  check('safeStorage is available on this OS', () => assert.strictEqual(available, true));

  if (available) {
    const secret = 'refresh-token-abc123';
    const sealed = safeStorage.encryptString(secret);
    check('ciphertext differs from plaintext', () => {
      assert.notStrictEqual(sealed.toString('base64'), secret);
      assert.ok(sealed.length > 0);
    });
    check('round-trips through DPAPI', () => {
      assert.strictEqual(safeStorage.decryptString(sealed), secret);
    });
    check('ciphertext never embeds the plaintext', () => {
      assert.strictEqual(sealed.toString('utf8').includes(secret), false);
    });
  }

  /* -- 2. compiled module surface ---------------------------------------- */
  console.log('\n[2] compiled main/preload bundles');
  for (const file of ['main.js', 'preload.js', 'serverConfig.js', 'vault.js', 'probe.js', 'downloader.js', 'player.js', 'paths.js', 'ipc.js']) {
    check(`dist/${file} exists`, () => assert.ok(existsSync(path.join(repoRoot, 'dist', file))));
  }

  const preloadSource = readFileSync(path.join(repoRoot, 'dist', 'preload.js'), 'utf8');
  check('preload exposes streamForgeDesktop through contextBridge', () => {
    assert.ok(preloadSource.includes('exposeInMainWorld'));
    assert.ok(preloadSource.includes('streamForgeDesktop'));
  });
  check('preload has no generic channel passthrough', () => {
    // Every invoke must name a concrete IPC constant, never a renderer-supplied
    // channel — the doc comment mentioning `invoke(channel, …)` is not code.
    const calls = preloadSource.match(/ipcRenderer\.invoke\([^)]*/g) || [];
    assert.ok(calls.length > 0, 'no invoke calls found');
    for (const call of calls) {
      // TS compiles `IPC.foo` to `ipc_js_1.IPC.foo`, so allow an optional
      // CommonJS namespace prefix while still requiring a named constant.
      assert.match(
        call,
        /ipcRenderer\.invoke\((?:[\w$]+\.)?IPC\.\w+/,
        `bare channel invoke: ${call}`,
      );
    }
  });

  const mainSource = readFileSync(path.join(repoRoot, 'dist', 'main.js'), 'utf8');
  check('main keeps contextIsolation on and nodeIntegration off', () => {
    assert.ok(/contextIsolation:\s*true/.test(mainSource));
    assert.ok(/nodeIntegration:\s*false/.test(mainSource));
  });

  /* -- 3. vault with real DPAPI ------------------------------------------ */
  console.log('\n[3] TokenVault (real DPAPI)');
  const tmpUserData = mkdtempSync(path.join(os.tmpdir(), 'streamforge-vault-'));

  // The vault module is CommonJS-friendly because the desktop tsconfig targets node16.
  const { TokenVault } = require(path.join(repoRoot, 'dist', 'vault.js'));
  const vault = new TokenVault(tmpUserData);

  const status = vault.getStatus();
  check('secure storage reported available', () => assert.strictEqual(status.secureStorageAvailable, true));
  check('no degradation warning on Windows', () => assert.strictEqual(status.warning, null));

  vault.writeTokens('srv-1', { accessToken: 'access-AAA', refreshToken: 'refresh-BBB' });

  const onDisk = readFileSync(path.join(tmpUserData, 'vault.json'), 'utf8');
  check('vault.json does not contain any plaintext token', () => {
    assert.strictEqual(onDisk.includes('access-AAA'), false);
    assert.strictEqual(onDisk.includes('refresh-BBB'), false);
  });
  check('vault.json stores base64 ciphertext', () => {
    const parsed = JSON.parse(onDisk);
    const entry = parsed.entries['srv-1'];
    assert.ok(entry, 'entry missing');
    assert.match(entry.accessToken, /^[A-Za-z0-9+/=]+$/);
    assert.match(entry.refreshToken, /^[A-Za-z0-9+/=]+$/);
  });

  const reread = vault.readTokens('srv-1');
  check('tokens decrypt back to their originals', () => {
    assert.strictEqual(reread.accessToken, 'access-AAA');
    assert.strictEqual(reread.refreshToken, 'refresh-BBB');
  });

  const reopened = new TokenVault(tmpUserData);
  check('a fresh instance decrypts the same values (real persistence)', () => {
    const tokens = reopened.readTokens('srv-1');
    assert.strictEqual(tokens.accessToken, 'access-AAA');
    assert.strictEqual(tokens.refreshToken, 'refresh-BBB');
  });

  vault.clear('srv-1');
  check('clear() removes the entry', () => {
    assert.deepStrictEqual(vault.readTokens('srv-1'), { accessToken: null, refreshToken: null });
  });

  rmSync(tmpUserData, { recursive: true, force: true });

  /* -- 4. serverConfig + downloader helpers under Electron -------------- */
  console.log('\n[4] config + URL normalisation under the Electron runtime');
  const { normalizeServerUrl, loadConfig, saveConfig, createEmptyConfig } = require(
    path.join(repoRoot, 'dist', 'serverConfig.js'),
  );
  check('normalizes a LAN address', () => {
    assert.deepStrictEqual(normalizeServerUrl('192.168.1.9:3000/'), {
      baseUrl: 'http://192.168.1.9:3000',
      wsUrl: 'ws://192.168.1.9:3000/ws',
    });
  });
  check('derives wss for https', () => {
    assert.strictEqual(normalizeServerUrl('https://rec.example.com').wsUrl, 'wss://rec.example.com/ws');
  });

  const cfgDir = mkdtempSync(path.join(os.tmpdir(), 'streamforge-cfg-'));
  const cfgPath = path.join(cfgDir, 'config.json');
  check('config round-trips', () => {
    saveConfig(cfgPath, createEmptyConfig());
    assert.strictEqual(loadConfig(cfgPath).version, 1);
  });
  rmSync(cfgDir, { recursive: true, force: true });

  /* -- summary ---------------------------------------------------------- */
  console.log('');
  if (failures.length > 0) {
    console.error(`[smoke] ${failures.length} check(s) FAILED`);
    for (const failure of failures) console.error(`  - ${failure}`);
    app.exit(1);
    return;
  }

  console.log('[smoke] all checks passed');
  app.exit(0);
});
