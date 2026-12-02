begin;

-- A Supabase OAuth token also carries the authenticated role. Keep it
-- out of the web application's regular Data API and Storage policies.
do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'profiles', 'games', 'entries', 'entry_sections',
    'tags', 'entry_tags', 'entry_images', 'share_links'
  ] loop
    execute format('drop policy if exists gamefolio_web_session_only on public.%I', table_name);
    execute format(
      'create policy gamefolio_web_session_only on public.%I as restrictive for all to authenticated
       using (((select auth.jwt()) ->> ''client_id'') is null)
       with check (((select auth.jwt()) ->> ''client_id'') is null)',
      table_name
    );
  end loop;
end;
$$;

drop policy if exists gamefolio_web_session_only on storage.objects;
create policy gamefolio_web_session_only on storage.objects
  as restrictive for all to authenticated
  using (bucket_id <> 'entry-images' or ((select auth.jwt()) ->> 'client_id') is null)
  with check (bucket_id <> 'entry-images' or ((select auth.jwt()) ->> 'client_id') is null);

create schema if not exists gamefolio_private;
revoke all on schema gamefolio_private from public, anon, authenticated;
grant usage on schema gamefolio_private to service_role;

-- Keep request IDs even if a draft is deleted, so retries cannot recreate it.
create table if not exists gamefolio_private.ai_draft_requests (
  user_id uuid not null references auth.users(id) on delete cascade,
  request_id uuid not null,
  entry_id uuid not null,
  payload_hash text not null,
  primary key (user_id, request_id)
);

revoke all on gamefolio_private.ai_draft_requests from public, anon, authenticated;
grant select, insert on gamefolio_private.ai_draft_requests to service_role;

-- Only this narrowly scoped check needs access to the Auth schema. Revoking a
-- consent removes its sessions, so a previously issued JWT stops working here.
create or replace function gamefolio_private.ai_session_active(
  p_user_id uuid, p_session_id uuid, p_client_id uuid
) returns boolean
language sql security definer set search_path = ''
as $$
  select exists (
    select 1 from auth.sessions
    where id = p_session_id and user_id = p_user_id and oauth_client_id = p_client_id
      and (not_after is null or not_after > now())
  );
$$;

revoke all on function gamefolio_private.ai_session_active(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function gamefolio_private.ai_session_active(uuid, uuid, uuid) to service_role;

grant insert on public.entries, public.entry_sections, public.entry_tags to service_role;
grant insert, update on public.tags to service_role;

create or replace function public.gamefolio_create_ai_draft(
  p_user_id uuid, p_session_id uuid, p_client_id uuid,
  p_request_id uuid, p_payload_hash text, p_draft jsonb
) returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  draft_id uuid := gen_random_uuid();
  existing_request gamefolio_private.ai_draft_requests%rowtype;
  tag_name text;
  saved_tag_id uuid;
begin
  if not gamefolio_private.ai_session_active(p_user_id, p_session_id, p_client_id) then
    return jsonb_build_object('outcome', 'unauthorized');
  end if;

  insert into gamefolio_private.ai_draft_requests (user_id, request_id, entry_id, payload_hash)
  values (p_user_id, p_request_id, draft_id, p_payload_hash)
  on conflict (user_id, request_id) do nothing;

  if not found then
    select * into strict existing_request from gamefolio_private.ai_draft_requests
      where user_id = p_user_id and request_id = p_request_id;
    if existing_request.payload_hash <> p_payload_hash then
      return jsonb_build_object('outcome', 'conflict');
    end if;
    if not exists (
      select 1 from public.entries where id = existing_request.entry_id and user_id = p_user_id
    ) then
      return jsonb_build_object('outcome', 'deleted');
    end if;
    return jsonb_build_object('outcome', 'replayed', 'id', existing_request.entry_id);
  end if;

  insert into public.entries (id, user_id, type, title, body, design_theme, status, favorite)
  values (
    draft_id, p_user_id, 'idea', p_draft ->> 'title', p_draft ->> 'body',
    nullif(p_draft ->> 'designTheme', ''), 'draft', false
  );

  insert into public.entry_sections (entry_id, user_id, kind, content, position)
  select draft_id, p_user_id, 'reference-link', link::text, (ordinality - 1)::integer
    from jsonb_array_elements(p_draft -> 'referenceLinks') with ordinality as links(link, ordinality);

  -- Acquire overlapping tag locks in a stable order across concurrent drafts.
  for tag_name in
    select distinct name from jsonb_array_elements_text(p_draft -> 'tags') as tags(name)
    order by name
  loop
    insert into public.tags (user_id, name) values (p_user_id, tag_name)
      on conflict (user_id, name) do update set name = excluded.name
      returning id into saved_tag_id;
    insert into public.entry_tags (entry_id, tag_id, user_id)
      values (draft_id, saved_tag_id, p_user_id);
  end loop;

  return jsonb_build_object('outcome', 'created', 'id', draft_id);
end;
$$;

revoke all on function public.gamefolio_create_ai_draft(uuid, uuid, uuid, uuid, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.gamefolio_create_ai_draft(uuid, uuid, uuid, uuid, text, jsonb)
  to service_role;

notify pgrst, 'reload schema';
commit;
