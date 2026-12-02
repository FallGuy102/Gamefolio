import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

test("database isolates OAuth clients and saves each authorized draft atomically", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  // Supply the Supabase-managed tables, helpers and roles used by the migrations.
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create schema storage;
    create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb);
    create table auth.sessions (
      id uuid primary key, user_id uuid references auth.users, oauth_client_id uuid, not_after timestamptz
    );
    create function auth.jwt() returns jsonb language sql stable as $$
      select current_setting('request.jwt.claims', true)::jsonb
    $$;
    create function auth.uid() returns uuid language sql stable as $$
      select (auth.jwt() ->> 'sub')::uuid
    $$;
    create table storage.buckets (
      id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]
    );
    create table storage.objects (bucket_id text, name text);
    create function storage.foldername(name text) returns text[] language sql immutable as $$
      select string_to_array(name, '/')
    $$;
    alter table storage.objects enable row level security;
    grant usage on schema auth, storage to authenticated;
    grant select, insert, update, delete on storage.objects to authenticated;
  `);
  const migration = (name) => readFile(new URL(`../supabase/migrations/${name}`, import.meta.url), "utf8");
  const initial = await migration("20260728000000_initial_schema.sql");
  // PostgreSQL already provides gen_random_uuid without loading pgcrypto.
  await db.exec(initial.replace("create extension if not exists pgcrypto;", ""));
  await db.exec(await migration("20261202185402_ai_draft_permissions.sql"));

  const user = "770ee382-1c24-44ba-9fc8-2d574106be05";
  const otherUser = "822827af-ed36-42fa-a142-753385782090";
  const session = "383827af-ed36-42fa-a142-753385782090";
  const otherSession = "c717a822-d14c-43c5-968c-e17b9eaad068";
  const client = "9da94a5b-c2e8-4555-bc42-8ae522fd7540";
  const request = "f83b6eff-2d46-4929-a5b1-bb8396faecb0";
  const failedRequest = "917f8666-8ca0-41bd-82a1-4732200a33cf";
  await db.query("insert into auth.users (id) values ($1), ($2)", [user, otherUser]);
  await db.query("insert into auth.sessions values ($1, $2, $3, null), ($4, $5, $3, null)",
    [session, user, client, otherSession, otherUser]);
  await db.query("insert into storage.objects values ('entry-images', $1)", [`${user}/one.png`]);

  const draft = {
    title: "测试草稿", body: "正文", designTheme: "叙事设计", tags: ["角色关系", "动作", "动作"],
    referenceLinks: [{ title: "参考", url: "https://example.com/notes" }],
    status: "complete", type: "review", favorite: true, userId: otherUser,
  };
  async function save(values = {}) {
    const result = await db.query(
      "select public.gamefolio_create_ai_draft($1, $2, $3, $4, $5, $6) as result",
      [values.user ?? user, values.session ?? session, client, values.request ?? request,
        values.hash ?? "example-hash", JSON.stringify(values.draft ?? draft)],
    );
    return result.rows[0].result;
  }

  await db.exec("set role service_role");
  assert.equal((await save({ user: otherUser })).outcome, "unauthorized");
  const created = await save();
  assert.equal(created.outcome, "created");
  assert.deepEqual(await save(), { outcome: "replayed", id: created.id });
  assert.equal((await save({ hash: "different" })).outcome, "conflict");
  const otherDraft = await save({ user: otherUser, session: otherSession });
  assert.equal(otherDraft.outcome, "created");
  assert.notEqual(otherDraft.id, created.id);

  // Force a late failure after inserting the request and its parent entry.
  await assert.rejects(save({ request: failedRequest, draft: { ...draft, tags: {} } }));
  assert.equal((await save({ request: failedRequest })).outcome, "created");

  await db.exec("set role authenticated");
  const setClaims = (claims) => db.query(
    "select set_config('request.jwt.claims', $1, false)", [JSON.stringify(claims)],
  );
  await setClaims({ sub: user });
  const ownEntries = await db.query("select id, user_id, type, status, favorite from public.entries");
  assert.equal(ownEntries.rows.length, 2);
  assert.deepEqual(ownEntries.rows.find(({ id }) => id === created.id), {
    id: created.id, user_id: user, type: "idea", status: "draft", favorite: false,
  });
  const { rows: refs } = await db.query("select kind, content from public.entry_sections where entry_id = $1", [created.id]);
  assert.deepEqual(refs.map((ref) => [ref.kind, JSON.parse(ref.content)]),
    [["reference-link", draft.referenceLinks[0]]]);
  assert.equal((await db.query("select tag_id from public.entry_tags where entry_id = $1", [created.id])).rows.length, 2);
  assert.equal((await db.query("select name from storage.objects")).rows.length, 1);
  await assert.rejects(save(), { code: "42501" });

  await setClaims({ sub: user, client_id: client });
  assert.equal((await db.query("select id from public.entries")).rows.length, 0);
  assert.equal((await db.query("select name from storage.objects")).rows.length, 0);
  await assert.rejects(db.query(
    "insert into public.entries (user_id, type, title) values ($1, 'idea', 'blocked')", [user],
  ), { code: "42501" });
  await assert.rejects(save(), { code: "42501" });

  await setClaims({ sub: user });
  await db.query("delete from public.entries where id = $1", [created.id]);
  await db.exec("set role service_role");
  assert.equal((await save()).outcome, "deleted");
  await db.exec("reset role");
  await db.query("delete from auth.sessions where id = $1", [session]);
  await db.exec("set role service_role");
  assert.equal((await save()).outcome, "unauthorized");
});
