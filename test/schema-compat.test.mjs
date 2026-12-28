import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureRuntimeSchema } from "../src/schema-compat.ts";

// Regression: the Worker went live ahead of its D1 migration, so every
// model button failed with "no such table: model_chat_api_preferences"
// and "table processed_chat_updates has no column named lease_token".
// ensureRuntimeSchema must heal a pre-migration database by itself.

function fakeDb(columnsByTable) {
  const statements = [];
  const db = {
    statements,
    prepare(sql) {
      statements.push(sql);
      return {
        bind() { return this; },
        async run() { return { meta: { changes: 1 } }; },
        async all() {
          const match = sql.match(/PRAGMA table_info\((\w+)\)/);
          const columns = match ? (columnsByTable[match[1]] ?? []) : [];
          return { results: columns.map((name) => ({ name })) };
        }
      };
    }
  };
  return db;
}

test("ensureRuntimeSchema creates missing table and columns on old schema", async () => {
  const db = fakeDb({
    processed_chat_updates: ["update_id", "chat_id", "status", "created_at", "updated_at"],
    models: ["id", "provider_key_id", "model_id"],
    user_image_model_preferences: ["user_id", "model_id"]
  });
  await ensureRuntimeSchema(db);
  const ddl = db.statements.join("\n");
  assert.match(ddl, /CREATE TABLE IF NOT EXISTS model_chat_api_preferences/);
  assert.match(ddl, /ALTER TABLE processed_chat_updates ADD COLUMN lease_token/);
  assert.match(ddl, /ALTER TABLE processed_chat_updates ADD COLUMN reply_stage/);
  assert.match(ddl, /ALTER TABLE models ADD COLUMN chat_api/);
  assert.match(ddl, /ALTER TABLE user_image_model_preferences ADD COLUMN image_mode/);

  // Cached per isolate: a second call issues no further statements.
  const count = db.statements.length;
  await ensureRuntimeSchema(db);
  assert.equal(db.statements.length, count);
});

test("ensureRuntimeSchema is a no-op ALTER-wise on migrated schema", async () => {
  const db = fakeDb({
    processed_chat_updates: ["update_id", "lease_token", "reply_stage"],
    models: ["id", "chat_api"],
    user_image_model_preferences: ["user_id", "image_mode"]
  });
  await ensureRuntimeSchema(db);
  assert.equal(db.statements.some((sql) => sql.startsWith("ALTER TABLE")), false);
});

test("fetch/queue/scheduled heal schema before handling", () => {
  const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const fetchAt = source.indexOf("async fetch(");
  const healAt = source.indexOf("await ensureRuntimeSchema(env.DB);", fetchAt);
  const callbackAt = source.indexOf("handleCallback(update", fetchAt);
  assert.ok(healAt > fetchAt && healAt < callbackAt,
    "schema healing must run before callback handling");
  assert.equal(source.split("await ensureRuntimeSchema(env.DB);").length - 1, 3);
});
