/// <reference types="vite/client" />

/**
 * Vite environment variables used by the web console.
 *
 * Kept intentionally tiny: nothing that could leak a secret is read at build
 * time, and there is no API base URL here — the base URL is resolved at runtime
 * (`runtimeConfig`), because the desktop shell can switch servers without a
 * rebuild.
 */
interface ImportMetaEnv {
  /** Shown in the sidebar footer; defaults to the package version. */
  readonly VITE_APP_VERSION?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
