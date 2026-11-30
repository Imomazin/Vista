-- Migration 16. Controlled customer onboarding. No public organisation creation or live billing.
begin;
create table public.vista_customer_invitations(
 email text primary key check(email=lower(btrim(email)) and length(email) between 3 and 254 and email ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'),
 organisation_name text not null check(length(btrim(organisation_name)) between 1 and 160),
 invited_by uuid not null references auth.users(id),
 created_at timestamptz not null default now(),
 expires_at timestamptz not null default now()+interval '7 days',
 revoked_at timestamptz,
 claimed_at timestamptz,
 claimed_by uuid references auth.users(id),
 organisation_id uuid unique references public.vista_organisations(id),
 check(expires_at>created_at),
 check((claimed_at is null and claimed_by is null and organisation_id is null) or (claimed_at is not null and claimed_by is not null and organisation_id is not null))
);
alter table public.vista_customer_invitations enable row level security;
revoke all on public.vista_customer_invitations from public,anon,authenticated,service_role;
grant select,insert,update on public.vista_customer_invitations to service_role;

-- The verified account's email is checked against auth.users, not a request-supplied address.
-- Restricted to the service role; used only after a verified email-link/code sign-in.
create function public.vista_claim_customer_invitation(p_user uuid)
returns uuid language plpgsql security definer set search_path='' as $$
declare
 verified_email text;
 invite public.vista_customer_invitations%rowtype;
 new_org uuid;
begin
 select lower(btrim(u.email)) into verified_email from auth.users u where u.id=p_user and u.email_confirmed_at is not null for update;
 if verified_email is null then return null; end if;
 select * into invite from public.vista_customer_invitations i where i.email=verified_email for update;
 if not found or invite.revoked_at is not null then return null; end if;
 if invite.claimed_at is not null then
  if invite.claimed_by=p_user and exists(select 1 from public.vista_memberships m where m.user_id=p_user and m.organisation_id=invite.organisation_id) then return invite.organisation_id; end if;
  return null;
 end if;
 if invite.expires_at<=now() or exists(select 1 from public.vista_memberships m where m.user_id=p_user) then return null; end if;
 insert into public.vista_organisations(name) values(invite.organisation_name) returning id into new_org;
 insert into public.vista_memberships(organisation_id,user_id,role) values(new_org,p_user,'owner');
 -- Founding access is not a paid subscription. Limits remain operator-defined.
 insert into public.vista_entitlements(organisation_id,plan,limits) values(new_org,'founding','{}'::jsonb);
 update public.vista_customer_invitations set claimed_at=now(),claimed_by=p_user,organisation_id=new_org where email=verified_email;
 return new_org;
end;
$$;
revoke all on function public.vista_claim_customer_invitation(uuid) from public,anon,authenticated,service_role;
grant execute on function public.vista_claim_customer_invitation(uuid) to service_role;
commit;
