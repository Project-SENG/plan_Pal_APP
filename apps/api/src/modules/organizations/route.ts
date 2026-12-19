/**
 * DC-069 routes. Every path that names an organization is tenant-bound: the service looks up the caller's role in that organization
 * first, so another tenant's organization answers 404 exactly like a missing one, and ids inside it (member, invitation) are only
 * ever matched together with the organization id.
 *
 *   GET    /api/v1/organizations                                   organizations the caller belongs to
 *   POST   /api/v1/organizations                                   create (the caller becomes owner)
 *   GET    /api/v1/organizations/{id}
 *   GET    /api/v1/organizations/{id}/members
 *   PATCH  /api/v1/organizations/{id}/members/{user_id}            change a role
 *   DELETE /api/v1/organizations/{id}/members/{user_id}            remove a member, or leave (user_id = yourself)
 *   GET    /api/v1/organizations/{id}/invitations
 *   POST   /api/v1/organizations/{id}/invitations                  the token is returned once
 *   DELETE /api/v1/organizations/{id}/invitations/{invitation_id}
 *   POST   /api/v1/organization-invitations/accept
 *   POST   /api/v1/organizations/{id}/ownership-transfer
 *   PATCH  /api/v1/organizations/{id}/seats
 *
 * No route accepts an owner or user id for the caller, and none reads task data.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DomainError, invalid, validRequest, validResponse } from '../domain/http.js';
import { requireIdentity } from '../identity/boundary.js';
import { OwnerThrottle } from '../../security/limits.js';
import type { Role } from './permissions.js';
import type { OrganizationService } from './service.js';

const ACCEPT_LIMITS = { perMinute: 10, perDay: 100 };
const CREATE_LIMITS = { perMinute: 6, perDay: 60 };

export function registerOrganizations(app: FastifyInstance, service: OrganizationService, now: () => number = Date.now) {
  const acceptThrottle = new OwnerThrottle(ACCEPT_LIMITS);
  const createThrottle = new OwnerThrottle(CREATE_LIMITS);
  const respond = (operation: string, status: number, body: unknown) => {
    if (!validResponse(operation, status, body)) throw new Error('Invalid domain response.');
    return body;
  };
  const limited = (throttle: OwnerThrottle, owner: string, reply: { header(name: string, value: string): unknown }) => {
    const taken = throttle.take(owner, now());
    if (taken.ok) return;
    void reply.header('Retry-After', String(taken.retryAfterSeconds));
    throw new DomainError(429, 'RATE_LIMITED', 'Too many requests. Wait a moment and try again.');
  };
  const user = (request: FastifyRequest) => requireIdentity(request).ownerId.toLowerCase();
  const check = (operation: string, request: FastifyRequest) => {
    if (!validRequest(operation, { params: request.params, query: request.query, body: request.body })) throw invalid();
  };
  const ids = (request: FastifyRequest) => request.params as { id: string; user_id: string; invitation_id: string };
  const lower = (value: string) => value.toLowerCase();

  app.get('/api/v1/organizations', async (request, reply) => {
    check('listOrganizations', request);
    return reply.code(200).send(respond('listOrganizations', 200, await service.list(user(request))));
  });
  app.post('/api/v1/organizations', async (request, reply) => {
    check('createOrganization', request);
    const owner = user(request); limited(createThrottle, owner, reply);
    return reply.code(201).send(respond('createOrganization', 201, await service.create(owner, (request.body as { name: string }).name)));
  });
  app.get('/api/v1/organizations/:id', async (request, reply) => {
    check('getOrganization', request);
    return reply.code(200).send(respond('getOrganization', 200, await service.get(user(request), lower(ids(request).id))));
  });
  app.get('/api/v1/organizations/:id/members', async (request, reply) => {
    check('listOrganizationMembers', request);
    return reply.code(200).send(respond('listOrganizationMembers', 200, await service.members(user(request), lower(ids(request).id))));
  });
  app.patch('/api/v1/organizations/:id/members/:user_id', async (request, reply) => {
    check('changeMemberRole', request);
    const { id, user_id } = ids(request);
    return reply.code(200).send(respond('changeMemberRole', 200, await service.changeRole(user(request), lower(id), lower(user_id), (request.body as { role: Role }).role)));
  });
  app.delete('/api/v1/organizations/:id/members/:user_id', async (request, reply) => {
    check('removeMember', request);
    const { id, user_id } = ids(request);
    await service.remove(user(request), lower(id), lower(user_id));
    return reply.code(204).send();
  });
  app.get('/api/v1/organizations/:id/invitations', async (request, reply) => {
    check('listOrganizationInvitations', request);
    return reply.code(200).send(respond('listOrganizationInvitations', 200, await service.listInvitations(user(request), lower(ids(request).id))));
  });
  app.post('/api/v1/organizations/:id/invitations', async (request, reply) => {
    check('createOrganizationInvitation', request);
    const body = request.body as { role: 'admin' | 'billing' | 'member'; label?: string };
    return reply.code(201).send(respond('createOrganizationInvitation', 201, await service.createInvitation(user(request), lower(ids(request).id), body.role, body.label)));
  });
  app.delete('/api/v1/organizations/:id/invitations/:invitation_id', async (request, reply) => {
    check('revokeOrganizationInvitation', request);
    const { id, invitation_id } = ids(request);
    await service.revokeInvitation(user(request), lower(id), lower(invitation_id));
    return reply.code(204).send();
  });
  app.post('/api/v1/organization-invitations/accept', async (request, reply) => {
    check('acceptOrganizationInvitation', request);
    const owner = user(request); limited(acceptThrottle, owner, reply);
    return reply.code(200).send(respond('acceptOrganizationInvitation', 200, await service.accept(owner, (request.body as { token: string }).token)));
  });
  app.post('/api/v1/organizations/:id/ownership-transfer', async (request, reply) => {
    check('transferOrganizationOwnership', request);
    return reply.code(200).send(respond('transferOrganizationOwnership', 200, await service.transferOwnership(user(request), lower(ids(request).id), lower((request.body as { new_owner_id: string }).new_owner_id))));
  });
  app.patch('/api/v1/organizations/:id/seats', async (request, reply) => {
    check('updateOrganizationSeats', request);
    return reply.code(200).send(respond('updateOrganizationSeats', 200, await service.updateSeats(user(request), lower(ids(request).id), (request.body as { seat_limit: number }).seat_limit)));
  });
}
