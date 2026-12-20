// DC-069: the permission matrix and the structural guarantees that need no database.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACTIONS, MATRIX, ROLES, may, mayChangeRole, mayInvite, mayRemove } from '../../apps/api/src/modules/organizations/permissions.js';

const dir = 'apps/api/src/modules/organizations';
const sources = readdirSync(dir).map((file) => [file, readFileSync(`${dir}/${file}`, 'utf8')] as const);

describe('permission matrix', () => {
  it('is exactly the documented table', () => {
    const table = Object.fromEntries(ACTIONS.map((action) => [action, ROLES.filter((role) => may(role, action))]));
    expect(table).toEqual({
      'org.read': ['owner', 'admin', 'billing', 'member'], 'members.read': ['owner', 'admin', 'billing', 'member'], leave: ['owner', 'admin', 'billing', 'member'],
      'invitations.read': ['owner', 'admin'], 'invitations.create': ['owner', 'admin'], 'invitations.revoke': ['owner', 'admin'],
      'members.remove': ['owner', 'admin'], 'members.role': ['owner', 'admin'], 'seats.manage': ['owner', 'billing'], 'ownership.transfer': ['owner'],
      'contract.read': ['owner', 'admin', 'billing'], 'invoices.read': ['owner', 'billing'], 'invoices.claim': ['owner', 'billing'],
      'funding.use': ['owner', 'admin', 'billing', 'member'], 'budget.read': ['owner', 'admin', 'billing'], 'budget.self': ['owner', 'admin', 'billing', 'member'],
    });
  });
  it('is frozen and names no task, list, plan, note or voice action', () => {
    expect(Object.isFrozen(MATRIX)).toBe(true);
    for (const action of ACTIONS) for (const word of action.split('.')) expect(word).not.toMatch(/^(tasks?|lists?|plans?|notes?|voice|commands?|schedule|content)$/i);
  });
  it('keeps admins below owners and other admins; nobody invites an owner', () => {
    expect(mayInvite('admin', 'admin')).toBe(false); expect(mayInvite('admin', 'member')).toBe(true); expect(mayInvite('owner', 'admin')).toBe(true);
    expect(mayInvite('billing', 'member')).toBe(false); expect(mayInvite('member', 'member')).toBe(false);
    expect(mayRemove('admin', 'admin')).toBe(false); expect(mayRemove('admin', 'owner')).toBe(false); expect(mayRemove('admin', 'member')).toBe(true);
    expect(mayRemove('billing', 'member')).toBe(false); expect(mayRemove('owner', 'admin')).toBe(true);
    expect(mayChangeRole('admin', 'member', 'owner')).toBe(false); expect(mayChangeRole('admin', 'member', 'admin')).toBe(false);
    expect(mayChangeRole('admin', 'admin', 'member')).toBe(false); expect(mayChangeRole('admin', 'member', 'billing')).toBe(true);
    expect(mayChangeRole('owner', 'member', 'owner')).toBe(true); expect(mayChangeRole('owner', 'member', 'member')).toBe(false);
  });
});

describe('administration has no path to task content', () => {
  const TASK_DATA = /\b(tasks|task_lists|classifications|classification_history|classification_inputs|schedule_blocks|plan_proposals|command_drafts|execution_records|availability|profile_goals|profile_responsibilities|jobs|consents)\b/;
  it('never names a task table or module in SQL or imports', () => {
    for (const [file, text] of sources) {
      const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(code, file).not.toMatch(TASK_DATA);
      expect(code, file).not.toMatch(/from '\.\.\/(domain\/(tasks|plans|schedule|classifications|availability|apply-plan)|jobs|commands|transcription|scheduling|classification)/);
    }
  });
  it('never takes a person from the request: every route derives the caller from the verified identity', () => {
    const route = sources.find(([file]) => file === 'route.ts')![1];
    expect(route).toContain('requireIdentity(request).ownerId');
    expect(route).not.toMatch(/headers\[|query\.user|body\.owner/);
  });
  it('uses the same ownership cap in the succession trigger as in the service', () => {
    const service = sources.find(([file]) => file === 'service.ts')![1];
    const cap = Number(/MAX_OWNED_ORGANIZATIONS = (\d+)/.exec(service)![1]);
    const succession = /CREATE FUNCTION dc069_succession\(\)[\s\S]*?END \$\$;/.exec(readFileSync('db/migrations/015_dc069_organizations.sql', 'utf8'))![0];
    expect(succession).toContain(`role = 'owner') >= ${cap},`);
  });
  it('never stores or logs the invitation token', () => {
    const service = sources.find(([file]) => file === 'service.ts')![1];
    expect(service).toMatch(/hashToken\(token\)/);
    expect(service).not.toMatch(/console\.|log\./);
    expect(readFileSync('db/migrations/015_dc069_organizations.sql', 'utf8')).not.toMatch(/\btoken\s+text/i);
  });
  it('scopes every membership, invitation and role query by organization id', () => {
    const service = sources.find(([file]) => file === 'service.ts')![1];
    const statements = [...service.matchAll(/(?:FROM|UPDATE|DELETE FROM) organization_(?:members|invitations)[\s\S]*?(?=, \[)/g)].map((m) => m[0]);
    expect(statements.length).toBeGreaterThan(8);
    for (const statement of statements) {
      if (/token_hash = \$1/.test(statement)) continue; // acceptance: the bearer token itself selects the organization
      if (/WHERE (m\.)?user_id = \$1/.test(statement)) continue; // the caller's own rows (own list, own owned-count)
      if (/FROM organization_members m/.test(statement)) continue;
      expect(statement, statement).toMatch(/org_id = \$\d/);
    }
  });
});
