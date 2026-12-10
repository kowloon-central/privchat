import type { Env } from "./types";
import { id, now } from "./utils";

export const DEFAULT_CHATLOG_MAX_BYTES = 50 * 1024 * 1024;
/** Prune down to this fraction of the budget so the job does not trim a little every day. */
export const PRUNE_TARGET_RATIO = 0.9;
/** Rough D1 cost per message beyond its body (row, indexes, receipts, reactions). */
export const MESSAGE_OVERHEAD_BYTES = 300;
const UNATTACHED_MEDIA_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PRUNE_BATCH = 1000;
const MAX_PRUNE_ROUNDS = 5;
const MAX_R2_LIST_PAGES = 3;

export function chatlogBudget(env: Env): number {
  const n = Number(env.CHATLOG_MAX_BYTES || DEFAULT_CHATLOG_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_CHATLOG_MAX_BYTES;
}

export interface ChatStorage {
  messageCount: number;
  bodyBytes: number;
  mediaBytes: number;
  mediaCount: number;
  estimatedBytes: number;
  oldestMessageAt: number | null;
}

export async function measureChatStorage(env: Env): Promise<ChatStorage> {
  const [msg, media] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM(LENGTH(CAST(body AS BLOB))), 0) AS bytes,
              MIN(created_at) AS oldest
       FROM messages`,
    ).first<{ n: number; bytes: number; oldest: number | null }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS bytes FROM media`,
    ).first<{ n: number; bytes: number }>(),
  ]);
  const messageCount = Number(msg?.n || 0);
  const bodyBytes = Number(msg?.bytes || 0);
  const mediaBytes = Number(media?.bytes || 0);
  return {
    messageCount,
    bodyBytes,
    mediaBytes,
    mediaCount: Number(media?.n || 0),
    estimatedBytes: bodyBytes + messageCount * MESSAGE_OVERHEAD_BYTES + mediaBytes,
    oldestMessageAt: msg?.oldest ?? null,
  };
}

export interface HousekeepingResult {
  trigger: string;
  dryRun: boolean;
  budgetBytes: number;
  targetBytes: number;
  bytesBefore: number;
  bytesAfter: number;
  messagesDeleted: number;
  mediaDeleted: number;
  mediaBytesFreed: number;
  orphanObjectsDeleted: number;
  unattachedMediaDeleted: number;
  oldestRemainingAt: number | null;
  notes: string[];
}

async function deleteR2Keys(env: Env, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) {
    await env.MEDIA.delete(keys.slice(i, i + 1000));
  }
}

async function cleanUnattachedMedia(
  env: Env,
  dryRun: boolean,
): Promise<{ count: number; bytes: number }> {
  const cutoff = now() - UNATTACHED_MEDIA_MAX_AGE_MS;
  const rows = await env.DB.prepare(
    `SELECT r2_key, size_bytes FROM media WHERE message_id IS NULL AND created_at < ?`,
  )
    .bind(cutoff)
    .all<{ r2_key: string; size_bytes: number }>();
  const list = rows.results || [];
  if (!list.length) return { count: 0, bytes: 0 };
  if (!dryRun) {
    await deleteR2Keys(env, list.map((r) => r.r2_key));
    await env.DB.prepare(`DELETE FROM media WHERE message_id IS NULL AND created_at < ?`)
      .bind(cutoff)
      .run();
  }
  return { count: list.length, bytes: list.reduce((a, r) => a + Number(r.size_bytes || 0), 0) };
}

/** R2 objects under media/ that no D1 media row points at (older than a day). */
async function cleanOrphanObjects(
  env: Env,
  dryRun: boolean,
  notes: string[],
): Promise<number> {
  const known = new Set<string>();
  const rows = await env.DB.prepare(`SELECT r2_key FROM media`).all<{ r2_key: string }>();
  for (const r of rows.results || []) known.add(r.r2_key);

  const cutoff = Date.now() - UNATTACHED_MEDIA_MAX_AGE_MS;
  const orphans: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_R2_LIST_PAGES; page++) {
    const listed = await env.MEDIA.list({ prefix: "media/", cursor, limit: 1000 });
    for (const obj of listed.objects) {
      if (!known.has(obj.key) && obj.uploaded.getTime() < cutoff) orphans.push(obj.key);
    }
    if (!listed.truncated) {
      cursor = undefined;
      break;
    }
    cursor = listed.cursor;
  }
  if (cursor) notes.push("R2 orphan scan stopped early (page limit); remaining objects checked next run");
  if (orphans.length && !dryRun) await deleteR2Keys(env, orphans);
  return orphans.length;
}

export async function runHousekeeping(
  env: Env,
  opts: { trigger: string; dryRun?: boolean },
): Promise<HousekeepingResult> {
  const dryRun = !!opts.dryRun;
  const budget = chatlogBudget(env);
  const target = Math.floor(budget * PRUNE_TARGET_RATIO);
  const notes: string[] = [];

  const unattached = await cleanUnattachedMedia(env, dryRun);
  const orphanObjects = await cleanOrphanObjects(env, dryRun, notes);

  const before = await measureChatStorage(env);
  let estimated = before.estimatedBytes - (dryRun ? unattached.bytes : 0);
  if (dryRun) estimated = Math.max(0, estimated);

  let messagesDeleted = 0;
  let mediaDeleted = unattached.count;
  let mediaBytesFreed = unattached.bytes;

  if (estimated > budget) {
    let remainingExcess = estimated - target;
    for (let round = 0; round < MAX_PRUNE_ROUNDS && remainingExcess > 0; round++) {
      const rows = await env.DB.prepare(
        `SELECT m.id, m.created_at,
                LENGTH(CAST(m.body AS BLOB)) AS body_bytes,
                COALESCE((SELECT SUM(size_bytes) FROM media WHERE message_id = m.id), 0) AS media_bytes,
                (SELECT COUNT(*) FROM media WHERE message_id = m.id) AS media_count
         FROM messages m
         ORDER BY m.created_at ASC, m.id ASC
         LIMIT ?`,
      )
        .bind(PRUNE_BATCH)
        .all<{
          id: string;
          created_at: number;
          body_bytes: number | null;
          media_bytes: number;
          media_count: number;
        }>();
      const candidates = rows.results || [];
      if (!candidates.length) break;

      let freed = 0;
      let last: { id: string; created_at: number } | null = null;
      let roundMsgs = 0;
      let roundMedia = 0;
      let roundMediaBytes = 0;
      for (const c of candidates) {
        if (freed >= remainingExcess) break;
        freed += Number(c.body_bytes || 0) + MESSAGE_OVERHEAD_BYTES + Number(c.media_bytes || 0);
        roundMsgs++;
        roundMedia += Number(c.media_count || 0);
        roundMediaBytes += Number(c.media_bytes || 0);
        last = c;
      }
      if (!last) break;

      const cond = `(created_at < ?1 OR (created_at = ?1 AND id <= ?2))`;
      if (!dryRun) {
        const keys = await env.DB.prepare(
          `SELECT r2_key FROM media WHERE message_id IN (SELECT id FROM messages WHERE ${cond})`,
        )
          .bind(last.created_at, last.id)
          .all<{ r2_key: string }>();
        await deleteR2Keys(env, (keys.results || []).map((k) => k.r2_key));
        await env.DB.batch([
          env.DB.prepare(
            `DELETE FROM media WHERE message_id IN (SELECT id FROM messages WHERE ${cond})`,
          ).bind(last.created_at, last.id),
          env.DB.prepare(`DELETE FROM messages WHERE ${cond}`).bind(last.created_at, last.id),
        ]);
      }
      messagesDeleted += roundMsgs;
      mediaDeleted += roundMedia;
      mediaBytesFreed += roundMediaBytes;
      remainingExcess -= freed;
      estimated -= freed;
    }
    if (remainingExcess > 0) {
      notes.push("still above prune target after max rounds; continues on next run");
    }
  }

  const after = dryRun ? { estimatedBytes: Math.max(0, estimated), oldestMessageAt: before.oldestMessageAt } : await measureChatStorage(env);

  const result: HousekeepingResult = {
    trigger: opts.trigger,
    dryRun,
    budgetBytes: budget,
    targetBytes: target,
    bytesBefore: before.estimatedBytes,
    bytesAfter: after.estimatedBytes,
    messagesDeleted,
    mediaDeleted,
    mediaBytesFreed,
    orphanObjectsDeleted: orphanObjects,
    unattachedMediaDeleted: unattached.count,
    oldestRemainingAt: after.oldestMessageAt,
    notes,
  };

  console.log("[housekeeping]", JSON.stringify(result));

  try {
    await env.DB.prepare(
      `INSERT INTO housekeeping_log
        (id, ran_at, trigger, dry_run, budget_bytes, bytes_before, bytes_after,
         messages_deleted, media_deleted, orphan_objects_deleted, media_bytes_freed,
         oldest_remaining_at, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id("hk"),
        now(),
        opts.trigger,
        dryRun ? 1 : 0,
        budget,
        result.bytesBefore,
        result.bytesAfter,
        messagesDeleted,
        mediaDeleted,
        orphanObjects,
        mediaBytesFreed,
        result.oldestRemainingAt,
        JSON.stringify({ unattachedMediaDeleted: unattached.count, notes }),
      )
      .run();
    await env.DB.prepare(
      `DELETE FROM housekeeping_log WHERE id NOT IN (
         SELECT id FROM housekeeping_log ORDER BY ran_at DESC LIMIT 90)`,
    ).run();
  } catch (err) {
    console.error("[housekeeping] failed to write log", err);
  }

  return result;
}
