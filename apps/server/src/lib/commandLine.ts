/**
 * Command-line splitting for configured binaries.
 *
 * `RECORDER_BIN` / `FFMPEG_BIN` may be a bare name on `PATH` (`N_m3u8DL-RE`), an
 * absolute path (`/opt/bin/N_m3u8DL-RE`), or a path-with-arguments
 * (`"C:\\Program Files\\node\\node.exe" C:\\tools\\recorder.js`). The last form is
 * what makes the app testable and lets an operator wrap the recorder without
 * rebuilding the image.
 *
 * We never use a shell: the string is split here and passed to `spawn(bin, args)`.
 * That keeps quotes and spaces working while shell metacharacters stay inert.
 */

export interface CommandSpec {
  /** Executable to spawn (no quoting). */
  readonly bin: string;
  /** Leading arguments baked into the configuration. */
  readonly args: readonly string[];
}

/**
 * Split a command line into an executable plus leading arguments.
 *
 * Handles single quotes, double quotes (including doubled `""` escapes) and bare
 * space separation. Never throws: an empty input yields an empty spec, which the
 * caller treats as a configuration error.
 */
export function splitCommandLine(commandLine: string): CommandSpec {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < commandLine.length; i += 1) {
    const char = commandLine[i]!;

    if (quote === null) {
      if (char === '"' || char === "'") {
        quote = char;
        hasToken = true;
        continue;
      }
      if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
        if (hasToken) {
          tokens.push(current);
          current = '';
          hasToken = false;
        }
        continue;
      }
      current += char;
      hasToken = true;
      continue;
    }

    if (char === quote) {
      // A doubled quote inside a double-quoted section is an escaped quote.
      if (quote === '"' && commandLine[i + 1] === '"') {
        current += '"';
        i += 1;
        continue;
      }
      quote = null;
      continue;
    }

    current += char;
  }

  if (hasToken) tokens.push(current);

  const [bin, ...args] = tokens;
  return { bin: bin ?? '', args };
}

/** Convenience: the executable name for display / health messages. */
export function commandDisplayName(spec: CommandSpec): string {
  return spec.bin.length === 0 ? '<unset>' : spec.bin;
}
