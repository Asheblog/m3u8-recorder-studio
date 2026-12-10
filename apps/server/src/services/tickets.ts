import crypto from 'node:crypto';
import { and, eq, lt } from 'drizzle-orm';
import type { DownloadTicketResponse } from '@m3u8-studio/shared';

import type { DbHandle } from '../db/client.js';
import { downloadTickets, mediaFiles } from '../db/schema.js';
import { nowIso } from '../lib/time.js';
import { randomSecret } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';

/**
 * Short-lived download tickets.
 *
 * A JWT must never travel in a URL: it lands in browser history, proxy logs and
 * `Referer` headers. Instead the authenticated client POSTs
 * `/api/files/:id/ticket` and receives an opaque ticket valid for 5 minutes,
 * bound to one file *and* one user, stored only as a SHA-256 hash.
 *
 * The ticket is deliberately reusable within its TTL — a `<video>` element
 * issues many range requests for a single file, and single-use semantics would
 * break seeking. It is bound to the file id, so it cannot be replayed against a
 * different file.
 */

export const TICKET_TTL_SECONDS = 300;

export class TicketService {
  constructor(private readonly dbh: DbHandle) {}

  /**
   * Mint a ticket for `fileId`, asserting the file belongs to `userId`.
   *
   * @param origin Absolute origin (`https://host:port`) used to build `url`.
   */
  issue(
    fileId: string,
    userId: string,
    origin: string,
  ): { response: DownloadTicketResponse; rawTicket: string } {
    const file = this.dbh.db
      .select()
      .from(mediaFiles)
      .where(and(eq(mediaFiles.id, fileId), eq(mediaFiles.isDeleted, false)))
      .get();

    if (!file) throw new AppError('NOT_FOUND', 'File not found');
    if (file.userId !== userId) {
      // Do not distinguish "exists but not yours" from "does not exist".
      throw new AppError('NOT_FOUND', 'File not found');
    }

    // Opportunistic cleanup of expired tickets keeps the table tiny.
    this.prune();

    const rawTicket = randomSecret(32);
    const ticketHash = hashTicket(rawTicket);
    const expiresAt = new Date(Date.now() + TICKET_TTL_SECONDS * 1000).toISOString();

    this.dbh.db
      .insert(downloadTickets)
      .values({
        ticketHash,
        fileId: file.id,
        userId,
        expiresAt,
        usedAt: null,
        createdAt: nowIso(),
      })
      .run();

    const base = origin.endsWith('/') ? origin.slice(0, -1) : origin;
    return {
      rawTicket,
      response: {
        ticket: rawTicket,
        url: `${base}/api/files/download/${encodeURIComponent(rawTicket)}`,
        fileId: file.id,
        expiresAt,
        expiresIn: TICKET_TTL_SECONDS,
        fileName: file.name,
        sizeBytes: Number(file.sizeBytes),
      },
    };
  }

  /**
   * Resolve a ticket to its file. Throws `NOT_FOUND` for expired/unknown tickets
   * (no oracle for guessing).
   */
  resolve(rawTicket: string): {
    ticketHash: string;
    file: typeof mediaFiles.$inferSelect;
    userId: string;
  } {
    const ticketHash = hashTicket(rawTicket);
    const row = this.dbh.db
      .select()
      .from(downloadTickets)
      .where(eq(downloadTickets.ticketHash, ticketHash))
      .get();

    if (!row) throw new AppError('NOT_FOUND', 'Download link is invalid or has expired');
    if (Date.parse(row.expiresAt) <= Date.now()) {
      this.dbh.db.delete(downloadTickets).where(eq(downloadTickets.ticketHash, ticketHash)).run();
      throw new AppError('NOT_FOUND', 'Download link has expired');
    }

    const file = this.dbh.db
      .select()
      .from(mediaFiles)
      .where(and(eq(mediaFiles.id, row.fileId), eq(mediaFiles.isDeleted, false)))
      .get();

    if (!file) throw new AppError('NOT_FOUND', 'File no longer exists');
    // The ticket must still belong to the file owner (a deleted-and-recreated
    // file id cannot be stolen through an old ticket).
    if (file.userId !== row.userId) throw new AppError('NOT_FOUND', 'File is no longer available');

    return { ticketHash, file, userId: row.userId };
  }

  /** Delete every ticket of a file (called when the file is deleted). */
  revokeForFile(fileId: string): void {
    this.dbh.db.delete(downloadTickets).where(eq(downloadTickets.fileId, fileId)).run();
  }

  prune(): number {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const result = this.dbh.db.delete(downloadTickets).where(lt(downloadTickets.expiresAt, cutoff)).run();
    return result.changes;
  }

  /** Mark a ticket as used (kept for audit purposes only; not enforced). */
  markUsed(ticketHash: string): void {
    this.dbh.db
      .update(downloadTickets)
      .set({ usedAt: nowIso() })
      .where(eq(downloadTickets.ticketHash, ticketHash))
      .run();
  }
}

export function hashTicket(rawTicket: string): string {
  return crypto.createHash('sha256').update(rawTicket, 'utf8').digest('hex');
}
