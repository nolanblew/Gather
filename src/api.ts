import type { Payload, Workspace, SearchResponse, SearchStatus, ListSharing, InvitationPreview } from './types';
import { descriptionError, descriptionImageUrl, descriptionLimits, externalDescriptionUrl, subitemLimits } from './itemDetails.ts';

export const AUTH_EXPIRED_EVENT = 'gather-auth-expired';

export interface AuthSession {
  authenticated: boolean;
  userId?: string;
  username?: string;
  setupRequired?: boolean;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function readResponse(response: Response): Promise<unknown> {
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) return null;
  try { return await response.json(); } catch { return null; }
}

function notifyAuthExpired(path: string, response: Response) {
  if (response.status === 401 && !path.startsWith('/api/auth/') && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AUTH_EXPIRED_EVENT));
  }
}

async function responseData<T>(path: string, response: Response, fallback: string): Promise<T> {
  const data = await readResponse(response) as { error?: string; code?: string } | null;
  // A proxy or captive portal can return an HTML error, including a 401.
  // Only Gather's JSON response can expire the session and discard open drafts.
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      (!response.ok && (typeof data.error !== 'string' || !data.error.trim()))) {
    throw new ApiError('The server returned an invalid response. Please try again.', 502);
  }
  notifyAuthExpired(path, response);
  if (!response.ok) throw new ApiError(data?.error || fallback, response.status, data?.code);
  return data as T;
}

async function request<T>(path: string, body?: unknown, fallback = 'Unable to save changes. Please try again.', signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { cache: 'no-store', credentials: 'same-origin', signal, ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  return responseData<T>(path, response, fallback);
}

function authSession(value: unknown, requireAuthenticated = false): AuthSession {
  const raw = value && typeof value === 'object' && 'session' in value && value.session && typeof value.session === 'object'
    ? value.session : value;
  const candidate = raw as Partial<AuthSession> | null;
  if (typeof candidate?.authenticated !== 'boolean' || (candidate.authenticated && (typeof candidate.userId !== 'string' || !candidate.userId || typeof candidate.username !== 'string')) || (requireAuthenticated && !candidate.authenticated)) {
    throw new ApiError('The server returned an invalid session. Please try again.', 502);
  }
  return {
    authenticated: candidate.authenticated,
    ...(typeof candidate?.userId === 'string' ? { userId: candidate.userId } : {}),
    ...(typeof candidate?.username === 'string' ? { username: candidate.username } : {}),
    ...(typeof candidate?.setupRequired === 'boolean' ? { setupRequired: candidate.setupRequired } : {}),
  };
}

function workspaceResponse(value: Workspace): Workspace {
  const validId = (id: unknown) => typeof id === 'string' && id.length > 0;
  if (!Number.isInteger(value.version) || value.version < 1 ||
      !Array.isArray(value.categories) || !Array.isArray(value.lists) ||
      value.categories.some(category => !validId(category?.id) || typeof category.name !== 'string') ||
      value.lists.some(list => !validId(list?.id) || typeof list.title !== 'string' ||
        !Array.isArray(list.items) || list.items.some(item => !validId(item?.id) || typeof item.text !== 'string') ||
        !Array.isArray(list.sections) || list.sections.some(section => !validId(section?.id) || typeof section.title !== 'string'))) {
    throw new ApiError('Gather did not return a complete workspace. Please try again.', 502);
  }
  return value;
}

const requestWorkspace = (path: string, body?: unknown) => request<Workspace>(path, body).then(workspaceResponse);
export const getWorkspace = () => requestWorkspace('/api/workspace');
export const runAction = (type: string, payload: Payload) => requestWorkspace('/api/actions', { type, payload });
export const restoreWorkspace = (document: unknown) => requestWorkspace('/api/import', document);
export const getCapabilities = () => request<{ features?: string[] }>('/api/capabilities');

export function listCoverUrl(listId: string, coverId?: string) {
  const path = `/api/lists/${encodeURIComponent(listId)}/cover`;
  return coverId ? `${path}?v=${encodeURIComponent(coverId)}` : path;
}

export async function uploadListCover(listId: string, image: Blob) {
  const path = listCoverUrl(listId);
  const response = await fetch(path, { method: 'PUT', cache: 'no-store', credentials: 'same-origin', headers: { 'Content-Type': image.type }, body: image });
  return workspaceResponse(await responseData<Workspace>(path, response, 'Unable to save the cover. Please try again.'));
}

export async function getSession(): Promise<AuthSession> {
  return authSession(await request<unknown>('/api/auth/session', undefined, 'Unable to verify your session. Please try again.'));
}
export async function login(username: string, password: string): Promise<AuthSession> {
  return authSession(await request<unknown>('/api/auth/login', { username, password }, 'Unable to sign in. Please check your details and try again.'), true);
}
export async function registerAccount(username: string, password: string): Promise<AuthSession> {
  return authSession(await request<unknown>('/api/auth/register', { username, password }, 'Unable to create your account. Please try again.'), true);
}
export const getSharing = (listId: string) => request<ListSharing>('/api/sharing?listId=' + encodeURIComponent(listId));
export const createInvitation = (listId: string) => request<ListSharing>('/api/sharing/invite', { listId });
export const revokeInvitation = (listId: string) => request<ListSharing>('/api/sharing/revoke', { listId });
export const removeMember = (listId: string, userId: string) => request<ListSharing>('/api/sharing/remove', { listId, userId });
export const leaveList = (listId: string) => requestWorkspace('/api/sharing/leave', { listId });
export const previewInvitation = (token: string) => request<InvitationPreview>('/api/invitations/preview', { token });
export const joinInvitation = (token: string) => requestWorkspace('/api/invitations/join', { token });
export async function logout(): Promise<AuthSession> {
  return authSession(await request<unknown>('/api/auth/logout', {}, 'Unable to sign out. Please try again.'), false);
}
export async function changePassword(currentPassword: string, newPassword: string): Promise<AuthSession> {
  return authSession(await request<unknown>('/api/auth/password', { currentPassword, newPassword }, 'Unable to change your password. Please try again.'), true);
}

export async function searchLists(query: string, scope: string, categoryId: string | null, signal: AbortSignal): Promise<SearchResponse> {
  return request<SearchResponse>('/api/search', { query, scope, categoryId, limit: 125 }, 'Smart search is unavailable. Showing text matches.', signal);
}
export async function getSearchStatus(): Promise<SearchStatus> {
  return request<SearchStatus>('/api/search/status', undefined, 'Search status is unavailable.');
}

// A local preflight keeps malformed backups away from the copy-import confirmation.
// The server repeats its complete validation before any write.
export function validateBackup(value: unknown): asserts value is Workspace {
  const document = value as Workspace;
  const fail = () => { throw new Error('This is not a valid Gather backup. The workspace has not changed.'); };
  if (!document || ![1, 2, 3, 4].includes(document.version) || !Array.isArray(document.categories) || !Array.isArray(document.lists) || document.categories.length > 100 || document.lists.length > 1000) fail();
  const ids = new Set<string>();
  const colors = ['sage', 'peach', 'lavender', 'sky', 'sand', 'rose'];
  const text = (s: unknown, max: number, required = false) => typeof s === 'string' && s.length <= max && (!required || !!s.trim());
  const id = (s: unknown) => { if (!text(s, 100, true) || ids.has(s as string)) fail(); ids.add(s as string); };
  const position = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;
  const categoryIds = new Set<string>();
  for (const c of document.categories) { if (!c) fail(); id(c.id); categoryIds.add(c.id); if (!text(c.name, 80, true) || !colors.includes(c.color) || !position(c.position)) fail(); }
  let count = 0;
  for (const l of document.lists) {
    if (!l) fail(); id(l.id);
    if (document.version >= 2 && (!['checklist', 'notes'].includes(l.kind) || !['manual', 'daily', 'weekly'].includes(l.repeatCadence))) fail();
    if (!text(l.title, 200, true) || !text(l.description, 4000) || !text(l.icon, 40, true) || !colors.includes(l.color) || !position(l.position) || (l.categoryId !== null && !categoryIds.has(l.categoryId)) || ['favorite', 'archived', 'isTemplate', 'isSample'].some(k => typeof l[k as keyof GatherListLike] !== 'boolean')) fail();
    if (![l.createdAt, l.updatedAt].every(s => text(s, 40, true) && Number.isFinite(Date.parse(s))) || !Array.isArray(l.sections) || !Array.isArray(l.items) || l.sections.length > 100 || l.items.length > 5000 || (count += l.items.length) > 20000) fail();
    const sections = new Set<string>();
    for (const s of l.sections) { if (!s) fail(); id(s.id); sections.add(s.id); if (!text(s.title, 200, true) || !position(s.position)) fail(); }
    const placeIds = new Set<string>();
    const recipientIds = new Set<string>();
    if (document.version >= 3) {
      if ((l.numbered !== undefined && typeof l.numbered !== 'boolean') || (l.places !== undefined && (!Array.isArray(l.places) || l.places.length > 100)) || (l.recipients !== undefined && (!Array.isArray(l.recipients) || l.recipients.length > 200))) fail();
      const label = (value: unknown, required: boolean) => typeof value === 'string' && text(value.trim().replace(/\s+/gu, ' '), 100, required);
      for (const place of l.places || []) {
        if (!place || !label(place.name, true) || !['city', 'store', 'home', 'work', 'online', 'other'].includes(place.kind === undefined ? 'other' : place.kind) || !label(place.region === undefined ? '' : place.region, false) || !text(place.countryCode === undefined ? '' : place.countryCode, 2) || !/^(?:[A-Z]{2})?$/.test(place.countryCode || '')) fail();
        id(place.id);
        placeIds.add(place.id);
      }
      for (const recipient of l.recipients || []) {
        if (!recipient || !label(recipient.name, true)) fail();
        id(recipient.id);
        recipientIds.add(recipient.id);
      }
    }
    for (const kind of ['person', 'place'] as const) {
      const keys = l[`${kind}GroupOrder`];
      if (keys === undefined) continue;
      const ids = kind === 'person' ? recipientIds : placeIds;
      if (!Array.isArray(keys) || new Set(keys).size !== keys.length || keys.some(key =>
        key !== 'unassigned' && !(kind === 'place' && key === 'anywhere') &&
        !(typeof key === 'string' && key.startsWith(kind + ':') && ids.has(key.slice(kind.length + 1))))) fail();
    }
    for (const i of l.items) {
      if (!i) fail();
      id(i.id);
      if (!text(i.text, 500, true) || !text(i.quantity, 100) || !text(i.note, 4000) || typeof i.checked !== 'boolean' || !position(i.position) || (i.sectionId !== null && !sections.has(i.sectionId))) fail();
      if (i.description !== undefined) {
        if (!Array.isArray(i.description) || i.description.length > descriptionLimits.blocks) fail();
        for (const block of i.description) {
          if (!block) { fail(); continue; }
          if (block.type === 'image') {
            if (typeof block.dataUrl !== 'string' || !descriptionImageUrl(block.dataUrl) ||
                !['inline', 'attachment'].includes(block.display) || (block.alt !== undefined && !text(block.alt, descriptionLimits.alt))) fail();
            continue;
          }
          if (!['paragraph', 'bullet', 'numbered', 'checkbox'].includes(block.type) || !Array.isArray(block.runs) || block.runs.length > 500 ||
              (block.type === 'checkbox' && typeof block.checked !== 'boolean')) fail();
          for (const run of block.runs) {
            if (!run || !text(run.text, descriptionLimits.text)) { fail(); continue; }
            for (const mark of ['bold', 'italic', 'underline', 'strike'] as const) {
              if (run[mark] !== undefined && typeof run[mark] !== 'boolean') fail();
            }
            const link = run.link;
            if (link !== undefined && (!link || (link.type === 'list' ? !text(link.listId, 100, true) :
              link.type !== 'external' || typeof link.url !== 'string' || !externalDescriptionUrl(link.url)))) fail();
          }
        }
        if (descriptionError(i.description)) fail();
      }
      if (i.subitems !== undefined) {
        if (!Array.isArray(i.subitems) || i.subitems.length > subitemLimits.count) fail();
        for (const step of i.subitems) {
          if (!step || !text(step.text, subitemLimits.text, true) || typeof step.checked !== 'boolean') { fail(); continue; }
          id(step.id);
        }
      }
      if (document.version < 3) continue;
      if (i.recipientId != null && !recipientIds.has(i.recipientId)) fail();
      if (i.recipientIds !== undefined && (Object.hasOwn(i, 'recipientId') || !Array.isArray(i.recipientIds) ||
          i.recipientIds.length > 200 || new Set(i.recipientIds).size !== i.recipientIds.length ||
          i.recipientIds.some(value => !recipientIds.has(value)))) fail();
      if (i.availability !== undefined) {
        const value = i.availability;
        if (!value || !['unassigned', 'anywhere', 'selected'].includes(value.mode) || !Array.isArray(value.placeIds) || value.placeIds.length > 25 || new Set(value.placeIds).size !== value.placeIds.length || value.placeIds.some(id => !placeIds.has(id)) || (value.mode === 'selected') !== Boolean(value.placeIds.length)) fail();
      }
    }
  }
}
type GatherListLike = Workspace['lists'][number];
