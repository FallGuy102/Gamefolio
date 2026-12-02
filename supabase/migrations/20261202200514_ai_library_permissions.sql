begin;

-- A draft-only OAuth consent must not gain access to existing entries.
create table public.gamefolio_ai_library_grants (
  user_id uuid not null references auth.users(id) on delete cascade,
  client_id uuid not null,
  grant_id uuid not null default gen_random_uuid(),
  primary key (user_id, client_id)
);
alter table public.gamefolio_ai_library_grants enable row level security;
revoke all on public.gamefolio_ai_library_grants from public, anon, authenticated;
grant select (user_id, client_id), insert (user_id, client_id) on public.gamefolio_ai_library_grants to authenticated;
grant delete on public.gamefolio_ai_library_grants to authenticated;
grant select on public.gamefolio_ai_library_grants to service_role;
create policy gamefolio_ai_library_web_owner on public.gamefolio_ai_library_grants
  for all to authenticated
  using (user_id = (select auth.uid()) and ((select auth.jwt()) ->> 'client_id') is null
    and ((select auth.jwt()) ->> 'is_anonymous') is distinct from 'true')
  with check (user_id = (select auth.uid()) and ((select auth.jwt()) ->> 'client_id') is null
    and ((select auth.jwt()) ->> 'is_anonymous') is distinct from 'true');

create table gamefolio_private.ai_library_actions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id uuid not null,
  client_id uuid not null,
  grant_id uuid not null,
  entry_id uuid not null,
  entry_version integer not null,
  action text not null check (action in ('delete_entry', 'share_entry')),
  expires_at timestamptz not null default (now() + interval '10 minutes')
);
create index on gamefolio_private.ai_library_actions (user_id, expires_at);
alter table gamefolio_private.ai_library_actions enable row level security;
revoke all on gamefolio_private.ai_library_actions from public, anon, authenticated;
grant select, insert, delete on gamefolio_private.ai_library_actions to service_role;

grant update on public.entries to service_role;
grant delete on public.entries, public.entry_sections, public.entry_tags to service_role;
grant insert, update on public.games, public.share_links to service_role;

create function gamefolio_private.ai_library_active(p_user_id uuid, p_session_id uuid, p_client_id uuid)
returns boolean language sql security invoker set search_path = ''
as $$
  select gamefolio_private.ai_session_active(p_user_id, p_session_id, p_client_id)
    and exists (select 1 from public.gamefolio_ai_library_grants
      where user_id = p_user_id and client_id = p_client_id);
$$;
revoke all on function gamefolio_private.ai_library_active(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function gamefolio_private.ai_library_active(uuid, uuid, uuid) to service_role;

create function public.gamefolio_ai_library(
  p_user_id uuid, p_session_id uuid, p_client_id uuid, p_action text, p_input jsonb
) returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  entry public.entries%rowtype;
  saved_game public.games%rowtype;
  saved_request gamefolio_private.ai_draft_requests%rowtype;
  target_id uuid := (p_input ->> 'id')::uuid;
  game_id_input uuid := (p_input ->> 'gameId')::uuid;
  tag_name text;
  saved_tag_id uuid;
  action_id uuid;
  query_text text := lower(coalesce(p_input ->> 'query', ''));
  result jsonb;
begin
  if not gamefolio_private.ai_library_active(p_user_id, p_session_id, p_client_id) then
    return jsonb_build_object('outcome', 'unauthorized');
  end if;

  if p_action = 'search_entries' then
    select coalesce(jsonb_agg(to_jsonb(page_rows)), '[]'::jsonb) into result from (
      select e.id, e.title, e.type, e.status, e.favorite, e.version, e.updated_at as "updatedAt",
        e.design_theme as "designTheme", e.game_id as "gameId", left(e.body, 220) as preview
      from public.entries e
      where e.user_id = p_user_id
        and (not (p_input ? 'type') or e.type = p_input ->> 'type')
        and (not (p_input ? 'status') or e.status = p_input ->> 'status')
        and (not (p_input ? 'favorite') or e.favorite = (p_input ->> 'favorite')::boolean)
        and (game_id_input is null or e.game_id = game_id_input)
        and (query_text = '' or strpos(lower(e.title || ' ' || e.body || ' ' || coalesce(e.design_theme, '')), query_text) > 0
          or exists (select 1 from public.entry_tags et join public.tags t on t.id = et.tag_id
            where et.entry_id = e.id and et.user_id = p_user_id and t.user_id = p_user_id
              and strpos(lower(t.name), query_text) > 0))
      order by e.updated_at desc, e.id desc
      limit least(31, greatest(1, coalesce((p_input ->> 'limit')::int, 20) + 1))
      offset greatest(0, coalesce((p_input ->> 'offset')::int, 0))
    ) page_rows;
    return jsonb_build_object('outcome', 'ok', 'entries', result);
  elsif p_action = 'list_games' then
    select coalesce(jsonb_agg(to_jsonb(page_rows)), '[]'::jsonb) into result from (
      select id, name, genres, platforms, developer, cover_url as "coverUrl", igdb_id as "igdbId"
      from public.games where user_id = p_user_id and (query_text = '' or strpos(lower(name), query_text) > 0)
      order by updated_at desc, id desc
      limit least(31, greatest(1, coalesce((p_input ->> 'limit')::int, 20) + 1))
      offset greatest(0, coalesce((p_input ->> 'offset')::int, 0))
    ) page_rows;
    return jsonb_build_object('outcome', 'ok', 'games', result);
  end if;

  if p_action in ('create_entry', 'create_game') then
    target_id := gen_random_uuid();
    insert into gamefolio_private.ai_draft_requests(user_id, request_id, entry_id, payload_hash)
    values (p_user_id, (p_input ->> 'requestId')::uuid, target_id,
      p_action || ':' || encode(sha256(convert_to((p_input - 'requestId')::text, 'UTF8')), 'hex'))
    on conflict (user_id, request_id) do nothing returning * into saved_request;
    if not found then
      select * into strict saved_request from gamefolio_private.ai_draft_requests
      where user_id = p_user_id and request_id = (p_input ->> 'requestId')::uuid;
      if saved_request.payload_hash <> p_action || ':' || encode(sha256(convert_to((p_input - 'requestId')::text, 'UTF8')), 'hex') then
        return jsonb_build_object('outcome', 'conflict');
      end if;
      if p_action = 'create_entry' then
        select * into entry from public.entries where id = saved_request.entry_id and user_id = p_user_id;
        if found then
          return jsonb_build_object('outcome', 'ok', 'id', entry.id, 'version', entry.version,
            'status', entry.status, 'replayed', true);
        end if;
      elsif exists (select 1 from public.games where id = saved_request.entry_id and user_id = p_user_id) then
        return jsonb_build_object('outcome', 'ok', 'id', saved_request.entry_id, 'replayed', true);
      end if;
      return jsonb_build_object('outcome', 'not_found');
    end if;
  end if;

  if p_action = 'create_game' then
    insert into public.games(id, user_id, name, developer, cover_url, genres, platforms)
    values (target_id, p_user_id, p_input ->> 'name', p_input ->> 'developer', p_input ->> 'coverUrl',
      array(select jsonb_array_elements_text(coalesce(p_input -> 'genres', '[]'))),
      array(select jsonb_array_elements_text(coalesce(p_input -> 'platforms', '[]'))));
    return jsonb_build_object('outcome', 'ok', 'id', target_id);
  elsif p_action = 'update_game' then
    update public.games g set
      name = coalesce(p_input ->> 'name', g.name),
      developer = case when p_input ? 'developer' then p_input ->> 'developer' else g.developer end,
      cover_url = case when p_input ? 'coverUrl' then p_input ->> 'coverUrl' else g.cover_url end,
      genres = case when p_input ? 'genres' then array(select jsonb_array_elements_text(p_input -> 'genres')) else g.genres end,
      platforms = case when p_input ? 'platforms' then array(select jsonb_array_elements_text(p_input -> 'platforms')) else g.platforms end,
      updated_at = clock_timestamp()
    where g.id = target_id and g.user_id = p_user_id returning * into saved_game;
    if not found then return jsonb_build_object('outcome', 'not_found'); end if;
    return jsonb_build_object('outcome', 'ok', 'id', saved_game.id);
  end if;

  if p_action = 'get_entry' then
    select * into entry from public.entries where id = target_id and user_id = p_user_id;
    if not found then return jsonb_build_object('outcome', 'not_found'); end if;
    return jsonb_build_object('outcome', 'ok', 'entry',
      jsonb_build_object('id', entry.id, 'type', entry.type, 'title', entry.title, 'body', entry.body,
        'gameId', entry.game_id, 'designTheme', entry.design_theme, 'status', entry.status,
        'favorite', entry.favorite, 'version', entry.version, 'updatedAt', entry.updated_at,
        'sections', coalesce((select jsonb_agg(jsonb_build_object('kind', s.kind, 'content', s.content) order by s.position, s.id)
          from public.entry_sections s where s.entry_id = entry.id and s.user_id = p_user_id and s.kind <> 'reference-link'), '[]'),
        'referenceLinks', coalesce((select jsonb_agg(s.content order by s.position, s.id)
          from public.entry_sections s where s.entry_id = entry.id and s.user_id = p_user_id and s.kind = 'reference-link'), '[]'),
        'tags', coalesce((select jsonb_agg(t.name order by t.name)
          from public.entry_tags et join public.tags t on t.id = et.tag_id
          where et.entry_id = entry.id and et.user_id = p_user_id and t.user_id = p_user_id), '[]'),
        'images', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'fileName', i.file_name, 'caption', i.caption)
            order by i.position, i.id)
          from public.entry_images i where i.entry_id = entry.id and i.user_id = p_user_id), '[]')));
  end if;

  if p_action = 'get_share' then
    if not exists (select 1 from public.entries where id = target_id and user_id = p_user_id) then
      return jsonb_build_object('outcome', 'not_found');
    end if;
    select id into action_id from public.share_links
      where entry_id = target_id and user_id = p_user_id and revoked_at is null
      order by created_at desc, id desc limit 1;
    return jsonb_build_object('outcome', 'ok', 'shareId', action_id);
  end if;

  if p_action in ('create_entry', 'update_entry') then
    if game_id_input is not null and not exists
      (select 1 from public.games where id = game_id_input and user_id = p_user_id)
    then
      -- Abort rather than retaining a failed create request ID.
      raise sqlstate 'PT404' using message = 'Game not found';
    end if;
    if p_action = 'create_entry' then
      insert into public.entries (id, user_id, type, title, body, game_id, design_theme, status, favorite)
      values (target_id, p_user_id, p_input ->> 'type', p_input ->> 'title',
        coalesce(p_input ->> 'body', ''), game_id_input, p_input ->> 'designTheme',
        coalesce(p_input ->> 'status', 'complete'), coalesce((p_input ->> 'favorite')::boolean, false)) returning * into entry;
    else
      select * into entry from public.entries where id = target_id and user_id = p_user_id for update;
      if not found then return jsonb_build_object('outcome', 'not_found'); end if;
      if entry.version is distinct from (p_input ->> 'version')::integer then
        return jsonb_build_object('outcome', 'conflict');
      end if;
      update public.entries e set
        type = coalesce(p_input ->> 'type', e.type),
        title = coalesce(p_input ->> 'title', e.title),
        body = coalesce(p_input ->> 'body', e.body),
        game_id = case when p_input ? 'gameId' then game_id_input else e.game_id end,
        design_theme = case when p_input ? 'designTheme' then p_input ->> 'designTheme' else e.design_theme end,
        status = coalesce(p_input ->> 'status', e.status),
        favorite = coalesce((p_input ->> 'favorite')::boolean, e.favorite),
        version = e.version + 1, updated_at = clock_timestamp()
      where e.id = target_id and e.user_id = p_user_id returning * into entry;
    end if;
    if p_input ? 'sections' then
      delete from public.entry_sections where entry_id = target_id and user_id = p_user_id and kind <> 'reference-link';
      insert into public.entry_sections(entry_id, user_id, kind, content, position)
      select target_id, p_user_id, item ->> 'kind', item ->> 'content', (ord - 1)::int
      from jsonb_array_elements(p_input -> 'sections') with ordinality as sections(item, ord)
      where item ->> 'kind' <> 'reference-link';
    end if;
    if p_input ? 'referenceLinks' then
      delete from public.entry_sections where entry_id = target_id and user_id = p_user_id and kind = 'reference-link';
      insert into public.entry_sections(entry_id, user_id, kind, content, position)
      select target_id, p_user_id, 'reference-link', item::text, (ord - 1)::int
      from jsonb_array_elements(p_input -> 'referenceLinks') with ordinality as links(item, ord);
    end if;
    if p_input ? 'tags' then
      delete from public.entry_tags where entry_id = target_id and user_id = p_user_id;
      for tag_name in select distinct value from jsonb_array_elements_text(p_input -> 'tags') order by value
      loop
        insert into public.tags(user_id, name) values (p_user_id, tag_name)
          on conflict (user_id, name) do update set name = excluded.name returning id into saved_tag_id;
        insert into public.entry_tags(entry_id, tag_id, user_id) values (target_id, saved_tag_id, p_user_id);
      end loop;
    end if;
    return jsonb_build_object('outcome', 'ok', 'id', target_id, 'version', entry.version, 'status', entry.status);
  end if;

  if p_action in ('delete_entry', 'share_entry', 'revoke_share') then
    select * into entry from public.entries where id = target_id and user_id = p_user_id for update;
    if not found then return jsonb_build_object('outcome', 'not_found'); end if;
    if p_action = 'revoke_share' then
      update public.share_links set revoked_at = clock_timestamp()
        where entry_id = target_id and user_id = p_user_id and revoked_at is null;
      -- A pending share approval from before the revoke must not republish the entry.
      delete from gamefolio_private.ai_library_actions
        where entry_id = target_id and user_id = p_user_id and action = 'share_entry';
      return jsonb_build_object('outcome', 'ok');
    end if;
    delete from gamefolio_private.ai_library_actions where user_id = p_user_id and expires_at <= now();
    insert into gamefolio_private.ai_library_actions(user_id, session_id, client_id, grant_id, entry_id, entry_version, action)
    select p_user_id, p_session_id, p_client_id, g.grant_id, target_id, entry.version, p_action
      from public.gamefolio_ai_library_grants g where g.user_id = p_user_id and g.client_id = p_client_id
    returning id into action_id;
    if not found then return jsonb_build_object('outcome', 'unauthorized'); end if;
    return jsonb_build_object('outcome', 'ok', 'intentId', action_id);
  end if;
  return jsonb_build_object('outcome', 'not_found');
end;
$$;
revoke all on function public.gamefolio_ai_library(uuid, uuid, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.gamefolio_ai_library(uuid, uuid, uuid, text, jsonb) to service_role;

-- Called only by the browser confirmation page after validating a normal web session.
create function public.gamefolio_ai_library_confirmation(p_user_id uuid, p_intent_id uuid, p_confirm boolean)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  intent gamefolio_private.ai_library_actions%rowtype;
  entry public.entries%rowtype;
  share_id uuid;
  image_paths jsonb;
begin
  select * into intent from gamefolio_private.ai_library_actions
    where id = p_intent_id and user_id = p_user_id and expires_at > now();
  if not found or not gamefolio_private.ai_session_active(p_user_id, intent.session_id, intent.client_id)
    or not exists (select 1 from public.gamefolio_ai_library_grants
      where user_id = p_user_id and client_id = intent.client_id and grant_id = intent.grant_id) then
    return jsonb_build_object('outcome', 'not_found');
  end if;
  select * into entry from public.entries where id = intent.entry_id and user_id = p_user_id for update;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;
  if entry.version <> intent.entry_version then return jsonb_build_object('outcome', 'conflict'); end if;
  if not p_confirm then
    return jsonb_build_object('outcome', 'ok', 'action', intent.action, 'title', entry.title, 'entryId', entry.id);
  end if;
  delete from gamefolio_private.ai_library_actions where id = p_intent_id and user_id = p_user_id and expires_at > now();
  if not found or not gamefolio_private.ai_session_active(p_user_id, intent.session_id, intent.client_id)
    or not exists (select 1 from public.gamefolio_ai_library_grants
      where user_id = p_user_id and client_id = intent.client_id and grant_id = intent.grant_id) then
    return jsonb_build_object('outcome', 'not_found');
  end if;
  if intent.action = 'delete_entry' then
    select coalesce(jsonb_agg(storage_path), '[]') into image_paths from public.entry_images
      where entry_id = entry.id and user_id = p_user_id
        and starts_with(storage_path, p_user_id::text || '/' || entry.id::text || '/');
    delete from public.entries where id = entry.id and user_id = p_user_id;
    return jsonb_build_object('outcome', 'ok', 'action', intent.action, 'imagePaths', image_paths);
  end if;
  select id into share_id from public.share_links
    where entry_id = entry.id and user_id = p_user_id and revoked_at is null
    order by created_at desc, id desc limit 1;
  if share_id is null then
    share_id := gen_random_uuid();
    insert into public.share_links(id, entry_id, user_id, token_hash)
      values (share_id, entry.id, p_user_id, encode(sha256(convert_to(share_id::text, 'UTF8')), 'hex'));
  end if;
  return jsonb_build_object('outcome', 'ok', 'action', intent.action, 'shareId', share_id);
end;
$$;
revoke all on function public.gamefolio_ai_library_confirmation(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.gamefolio_ai_library_confirmation(uuid, uuid, boolean) to service_role;

notify pgrst, 'reload schema';
commit;
