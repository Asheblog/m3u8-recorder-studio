import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FILE_NAME,
  formatBytes,
  formatDuration,
  maskLogLine,
  maskUrl,
  sanitizeFileName,
  stripAnsi,
  toSingleLine,
} from '../src/index.js';

describe('formatBytes', () => {
  it('formats common sizes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(-5)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1024)).toBe('1 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(1024 * 1024)).toBe('1 MB');
    expect(formatBytes(1_572_864)).toBe('1.5 MB');
    expect(formatBytes(1024 ** 3)).toBe('1 GB');
    expect(formatBytes(1024 ** 4)).toBe('1 TB');
  });

  it('honours fractionDigits', () => {
    expect(formatBytes(1536, 0)).toBe('2 KB');
    expect(formatBytes(1536, 2)).toBe('1.5 KB');
    expect(formatBytes(1234, 2)).toBe('1.21 KB');
  });
});

describe('formatDuration', () => {
  it('formats seconds / minutes / hours', () => {
    expect(formatDuration(0)).toBe('00:00');
    expect(formatDuration(-1)).toBe('00:00');
    expect(formatDuration(59)).toBe('00:59');
    expect(formatDuration(60)).toBe('01:00');
    expect(formatDuration(3599)).toBe('59:59');
    expect(formatDuration(3600)).toBe('01:00:00');
    expect(formatDuration(3661)).toBe('01:01:01');
    expect(formatDuration(86_400)).toBe('24:00:00');
  });
});

describe('maskUrl', () => {
  it('masks sensitive query parameters', () => {
    const masked = maskUrl('https://example.com/play.m3u8?token=supersecret&user=42');
    expect(masked).not.toContain('supersecret');
    expect(masked).toContain('user=42');
    expect(masked).toContain('token=***');
  });

  it('masks userinfo credentials', () => {
    const masked = maskUrl('https://alice:hunter2@example.com/live.m3u8');
    expect(masked).not.toContain('hunter2');
    expect(masked).not.toContain('alice');
    expect(masked).toContain('example.com');
  });

  it('masks keys / signatures / api keys', () => {
    for (const param of ['key=abcdef', 'api_key=abcdef', 'signature=abcdef', 'ticket=abcdef']) {
      const masked = maskUrl(`https://example.com/a?${param}`);
      expect(masked, param).not.toContain('abcdef');
      expect(masked, param).toContain('***');
    }
  });

  it('keeps non-sensitive params intact', () => {
    expect(maskUrl('https://example.com/a?page=2&sort=asc')).toBe(
      'https://example.com/a?page=2&sort=asc',
    );
  });

  it('strips CRLF and tolerates non-URL input', () => {
    expect(maskUrl('https://example.com/a\r\nSet-Cookie: x=1')).not.toContain('\r\n');
    expect(maskUrl('not a url')).toBe('not a url');
    expect(maskUrl('')).toBe('');
  });
});

describe('maskLogLine', () => {
  it('masks bearer tokens', () => {
    const line = maskLogLine('Authorization: Bearer abcdefghijklmnop1234567890');
    expect(line).not.toContain('abcdefghijklmnop1234567890');
    expect(line).toContain('Bearer ***');
  });

  it('masks JWTs', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    expect(maskLogLine(`token: ${jwt}`)).not.toContain(jwt);
  });

  it('masks URLs embedded in a log line', () => {
    const line = maskLogLine('[info] fetching https://cdn.example.com/a.m3u8?token=s3cr3t done');
    expect(line).not.toContain('s3cr3t');
    expect(line).toContain('cdn.example.com');
  });

  it('masks key=value secrets and collapses newlines', () => {
    const line = maskLogLine('downloading password=hunter2\nnext');
    expect(line).not.toContain('hunter2');
    expect(line).not.toContain('\n');
  });

  it('returns empty string for empty input', () => {
    expect(maskLogLine('')).toBe('');
  });
});

describe('sanitizeFileName', () => {
  it('strips path traversal attempts', () => {
    expect(sanitizeFileName('../../etc/passwd')).not.toContain('..');
    expect(sanitizeFileName('../../etc/passwd')).not.toContain('/');
    expect(sanitizeFileName('..\\..\\windows\\system32\\cmd.exe')).not.toContain('\\');
    expect(sanitizeFileName('..\\..\\windows\\system32\\cmd.exe')).not.toContain('..');
    expect(sanitizeFileName('....//....//etc/passwd')).not.toContain('..');
  });

  it('strips path separators', () => {
    expect(sanitizeFileName('a/b/c.mp4')).toBe('a_b_c.mp4');
    expect(sanitizeFileName('a\\b\\c.mp4')).toBe('a_b_c.mp4');
  });

  it('strips control characters', () => {
    const result = sanitizeFileName('bad\u0000name\u001f.mp4');
    expect(result).toBe('badname.mp4');
  });

  it('strips Windows reserved characters', () => {
    const result = sanitizeFileName('a<b>c:d"e|f?g*h.mp4');
    expect(result).toBe('abcdefgh.mp4');
  });

  it('neutralises Windows reserved device names', () => {
    expect(sanitizeFileName('CON')).toBe('_CON');
    expect(sanitizeFileName('con')).toBe('_con');
    expect(sanitizeFileName('NUL.mp4')).toBe('_NUL.mp4');
    expect(sanitizeFileName('COM1.tar.gz')).toBe('_COM1.tar.gz');
    expect(sanitizeFileName('lpt9')).toBe('_lpt9');
    expect(sanitizeFileName('CONSOLE')).toBe('CONSOLE');
  });

  it('falls back to "recording" for unusable input', () => {
    expect(sanitizeFileName('')).toBe(DEFAULT_FILE_NAME);
    expect(sanitizeFileName('   ')).toBe(DEFAULT_FILE_NAME);
    expect(sanitizeFileName('...')).toBe(DEFAULT_FILE_NAME);
    expect(sanitizeFileName('/')).toBe(DEFAULT_FILE_NAME);
    expect(sanitizeFileName(null)).toBe(DEFAULT_FILE_NAME);
    expect(sanitizeFileName(undefined)).toBe(DEFAULT_FILE_NAME);
    expect(sanitizeFileName('<>:"|?*')).toBe(DEFAULT_FILE_NAME);
  });

  it('limits length while preserving the extension', () => {
    const long = `${'a'.repeat(500)}.mp4`;
    const result = sanitizeFileName(long);
    expect(result.length).toBeLessThanOrEqual(200);
    expect(result.endsWith('.mp4')).toBe(true);

    const custom = sanitizeFileName('b'.repeat(100), { maxLength: 20 });
    expect(custom.length).toBe(20);
  });

  it('budgets UTF-8 bytes without splitting a character or losing the extension', () => {
    expect(sanitizeFileName('录'.repeat(120), { maxLength: 120 })).toBe('录'.repeat(40));
    expect(sanitizeFileName('📹📹📹.mp4', { maxLength: 10 })).toBe('📹.mp4');
  });

  it('trims trailing dots and spaces (invalid on Windows)', () => {
    expect(sanitizeFileName('name.  ')).toBe('name');
    expect(sanitizeFileName('  name.mp4  ')).toBe('name.mp4');
  });

  it('keeps ordinary names untouched', () => {
    expect(sanitizeFileName('My Show - Episode 01 (1080p).mp4')).toBe(
      'My Show - Episode 01 (1080p).mp4',
    );
    expect(sanitizeFileName('中文 錄影 01.mp4')).toBe('中文 錄影 01.mp4');
  });
});

describe('stripAnsi / toSingleLine', () => {
  it('removes ANSI escapes', () => {
    expect(stripAnsi('\u001b[31mred\u001b[0m')).toBe('red');
  });

  it('collapses multi-line text', () => {
    expect(toSingleLine('a\nb\r\nc')).toBe('a b c');
    expect(toSingleLine('x'.repeat(10), 5)).toBe('xxxx…');
  });
});
