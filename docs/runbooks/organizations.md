# Organizations, invitations and seats (DC-069)

Operations notes for the organization identity layer. Source: `apps/api/src/modules/organizations/`, migration `db/migrations/013_dc069_organizations.sql`, contract operations `*Organization*` in `packages/contracts`.

## Model

| Table | Holds | Person data |
| --- | --- | --- |
| `organizations` | name, `seat_limit` (1 to 100, default 5) | none |
| `organization_members` | one row per (organization, user): role `owner`, `admin`, `billing` or `member` | `user_id` (references `user_profiles`, ON DELETE CASCADE) |
| `organization_invitations` | SHA-256 of a bearer token, role, label, expiry (at most 30 days, 7 by default), state `pending`, `accepted` or `revoked` | `created_by`, `accepted_by` (ON DELETE SET NULL) |

Identity in this product is an opaque account id with no email, and the API sends no email. An invitation is therefore a bearer token: the creator receives it once in the create response and passes it on over a channel of their choice. Only its hash is stored, it is never listed and never logged.

## Permission matrix

| Action | owner | admin | billing | member |
| --- | --- | --- | --- | --- |
| Read organization and member list | yes | yes | yes | yes |
| Leave | yes (not the last owner) | yes | yes | yes |
| List, create, revoke invitations | yes | yes (billing/member roles only) | no | no |
| Remove a member / change a role | yes | billing and member only; never an admin or owner, never own role | no | no |
| Change seat limit | yes | no | yes | no |
| Transfer ownership | yes | no | no | no |

Nobody invites an owner. An owner promotes an existing member, or transfers ownership (the new owner is promoted first, then the old owner becomes admin, in one transaction).

**Task content is out of reach by construction.** There is no organization action that touches tasks, lists, plans, notes, voice or commands; the organization tables carry no `owner_id` and have no foreign key to any task table; tasks stay keyed by the owner's own id and the existing endpoints answer 404 to anyone else, whatever their organization role. `tests/foundation/organizations.test.ts` fails if the organization module ever names a task table or module.

## Tenant isolation

Every organization route resolves the caller's role in the named organization first. Not a member (another tenant's organization, a made-up id) is the same 404 as a missing organization; a member without the right is 403. Member and invitation ids are matched together with the organization id, so an id from another organization finds nothing.

## Seats and concurrency

Enforced in PostgreSQL, not in the application, so any number of API replicas agree: a `BEFORE INSERT` trigger locks the organization row, counts members and refuses the insert (409 `SEAT_LIMIT_REACHED`) when none is free. Acceptance runs in one transaction: invitation claimed, member inserted. A refused seat rolls the claim back, so the invitation stays pending and can be used after seats are added. Shrinking `seat_limit` below the member count is refused. The seat count is membership; pending invitations do not reserve seats.

## Invitation lifecycle

Created (pending) then accepted, revoked or expired. Acceptance is a conditional `UPDATE ... WHERE state = 'pending' AND expires_at > now()`, so of two simultaneous uses of one token exactly one wins. Unknown, expired, replayed and revoked tokens all return the same 404 (no oracle). Accept calls are throttled per account (10 a minute, 100 a day). At most 100 pending invitations per organization; expired rows are ignored by listings and can be purged with a plain `DELETE ... WHERE state <> 'pending' AND created_at < now() - interval '90 days'`.

## Last owner

A trigger refuses removing or demoting the last owner (409 `LAST_OWNER_REQUIRED`), serialized by the organization row lock, so two owners leaving at once leave one. Account erasure is the exception the trigger cannot refuse: when the last owner's profile is erased, the longest-standing admin (else billing, else member) becomes owner; if nobody remains the organization row is deleted.

## Operating it

* Seats stuck: `SELECT o.id, o.seat_limit, count(m.*) FROM organizations o LEFT JOIN organization_members m ON m.org_id = o.id GROUP BY 1,2;`
* Ownerless organization (should return no rows): `SELECT id FROM organizations o WHERE NOT EXISTS (SELECT 1 FROM organization_members m WHERE m.org_id = o.id AND m.role = 'owner');`
* A user who lost every owner path cannot be fixed through the API by design; fix in SQL by setting one member's role to `owner` (the trigger allows promotion).
* Migration number 013 leaves 012 to the referral redemption branch; whichever merges second must keep the list in `scripts/contracts/test-db.mjs` in order.

## Not in this ticket

Rename or delete an organization, email delivery of invitations, a client UI, org-wide paid access (an organization seat does not grant any member a paid capability; entitlements stay per account from DC-056), and multi-shard placement of organization rows (the DC-046 owner move covers `owner_id` tables only).
