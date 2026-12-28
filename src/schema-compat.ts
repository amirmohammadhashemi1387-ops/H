/**
 * Runtime schema self-healing.
 *
 * Production deploys apply D1 migrations before deploying the Worker, but
 * that ordering is not guaranteed in practice: a Worker can go live while
 * its migration has not run (failed/skipped deploy step, manual deploy),
 * and then every query touching the new table/columns throws — e.g. all
 * model buttons failing with "no such table: model_chat_api_preferences"
 * and "table processed_chat_updates has no column named lease_token".
 *
 * ensureRuntimeSchema idempotently creates the objects recent migrations
 * add, so new code also works against a pre-migration database. It runs
 * once per isolate (cached promise) and never throws into the request
 * path: if healing itself fails, the original queries surface the error.
 */

const ensured = new WeakMap<object, Promise<void>>();

async function tableColumns(db: D1Database, table: string): Promise<Set<string>> {
  const result = await db.prepare(`PRAGMA table_info(${table})`)
    .all<{ name: string }>();
  return new Set(result.results.map((row) => row.name));
}

async function addColumnIfMissing(
  db: D1Database,
  table: string,
  column: string,
  definition: string,
  existing: Set<string>
): Promise<void> {
  if (existing.has(column)) return;
  try {
    await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run();
  } catch (error) {
    // A concurrent isolate may have added it first; anything else is real.
    const message = error instanceof Error ? error.message : "";
    if (!/duplicate column/i.test(message)) throw error;
  }
}

async function heal(db: D1Database): Promise<void> {
  // Migration 0018: Responses-API preference per route/endpoint.
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS model_chat_api_preferences (" +
    "provider_key_id TEXT NOT NULL REFERENCES user_api_keys(id) ON DELETE CASCADE, " +
    "model_id TEXT NOT NULL, " +
    "route TEXT NOT NULL CHECK (route IN ('direct', 'litellm')), " +
    "endpoint TEXT NOT NULL, " +
    "api_format TEXT NOT NULL CHECK (api_format IN ('responses')), " +
    "updated_at INTEGER NOT NULL, " +
    "PRIMARY KEY (provider_key_id, model_id, route, endpoint))"
  ).run();

  // Migration 0017: queue lease ownership + reply progress.
  const processed = await tableColumns(db, "processed_chat_updates");
  if (processed.size) {
    await addColumnIfMissing(db, "processed_chat_updates", "lease_token", "TEXT", processed);
    await addColumnIfMissing(db, "processed_chat_updates", "reply_stage", "TEXT", processed);
  }

  // Migration 0016: legacy per-model Responses flag.
  const models = await tableColumns(db, "models");
  if (models.size) {
    await addColumnIfMissing(db, "models", "chat_api", "TEXT", models);
  }

  // Migration 0015: image mode flag on the image-model preference.
  const imagePrefs = await tableColumns(db, "user_image_model_preferences");
  if (imagePrefs.size) {
    await addColumnIfMissing(
      db, "user_image_model_preferences", "image_mode",
      "INTEGER NOT NULL DEFAULT 0", imagePrefs
    );
  }
}

export function ensureRuntimeSchema(db: D1Database): Promise<void> {
  let pending = ensured.get(db);
  if (!pending) {
    pending = heal(db).catch((error) => {
      // Do not cache a failure forever: the next request may succeed once
      // the migration lands. Never break the request path over healing.
      ensured.delete(db);
      console.error(
        "Runtime schema self-healing failed:",
        error instanceof Error ? error.message : "unknown error"
      );
    });
    ensured.set(db, pending);
  }
  return pending;
}
