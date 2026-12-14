import type {
  DiscogsCollectionResponse,
  DiscogsInventoryPage,
  DiscogsListItem,
  DiscogsUserProfile,
  DiscogsMaster,
  DiscogsMasterVersionsResponse,
  DiscogsRelease,
  DiscogsWantlistResponse,
} from "./types/discogs-api";
import { logger } from "./util/logger";

const DISCOGS_API_BASE = "https://api.discogs.com";
const USER_AGENT = "discogs-fade-backend/0.1 +https://github.com/discogs-fade";

export class DiscogsNotFoundError extends Error {}

/**
 * A Discogs failure worth waiting out: a rate limit, a 5xx or a network error. The queue pauses
 * and retries the same job instead of failing it. `retryAfterMs` is Discogs' `Retry-After`, if sent.
 */
export class DiscogsTransientError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
  }
}

/**
 * Discogs answered 5xx. It may be an outage or just this one release; the queue retries the job
 * a few times at its normal pace, then sets it aside, and pauses only when it keeps happening.
 */
export class DiscogsServerError extends DiscogsTransientError {}

/** Discogs answered 429. */
export class DiscogsRateLimitError extends DiscogsTransientError {}

/** Discogs rejected our token (401/403). Retrying cannot help, so the run fails. */
export class DiscogsAuthError extends Error {}

/** Discogs won't paginate past page 100 of another seller's inventory. Not a token problem. */
export class DiscogsPaginationCapError extends Error {}

function retryAfterMs(res: Response): number | null {
  const seconds = Number(res.headers.get("Retry-After"));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

/** Every request is made with a collector's own personal access token; there is no server-wide one. */
async function discogsRequest<T>(method: "GET" | "PUT" | "DELETE", path: string, token: string): Promise<T> {
  const headers: Record<string, string> = { "User-Agent": USER_AGENT, Authorization: `Discogs token=${token}` };

  logger.request("DISCOGS", method, path);
  const start = Date.now();
  let res: Response;
  try {
    res = await fetch(`${DISCOGS_API_BASE}${path}`, { method, headers });
  } catch (err) {
    throw new DiscogsTransientError(`Discogs request failed for ${path}: ${String(err)}`);
  }
  logger.response("DISCOGS", method, path, res.status, Date.now() - start);

  if (res.status === 404) {
    throw new DiscogsNotFoundError(`Discogs resource not found: ${path}`);
  }
  if (res.status === 429) {
    throw new DiscogsRateLimitError(
      `Discogs API error 429 for ${path}: ${await res.text()}`,
      retryAfterMs(res),
    );
  }
  if (res.status === 401 || res.status === 403) {
    const body = await res.text();
    if (res.status === 403 && body.includes("Pagination above")) {
      throw new DiscogsPaginationCapError(`Discogs pagination cap for ${path}: ${body}`);
    }
    throw new DiscogsAuthError(`Discogs refused our token (${res.status}) for ${path}: ${body}`);
  }
  if (res.status >= 500) {
    throw new DiscogsServerError(`Discogs API error ${res.status} for ${path}`);
  }
  if (!res.ok) {
    throw new Error(`Discogs API error ${res.status} for ${path}: ${await res.text()}`);
  }

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function discogsGet<T>(path: string, token: string): Promise<T> {
  return discogsRequest<T>("GET", path, token);
}

/** Who a personal access token belongs to. Rejects with `DiscogsAuthError` when Discogs does not accept the token. */
export function getIdentity(token: string) {
  return discogsGet<{ id: number; username: string }>("/oauth/identity", token);
}

/**
 * The marketplace currency of the collector's Discogs account (`curr_abbr`, e.g. "EUR"): the one
 * `GET /releases/{id}` prices in, whatever `curr_abbr` it is given. Null when Discogs sent none.
 */
export async function getUserCurrency(username: string, token: string): Promise<string | null> {
  const profile = await discogsGet<{ curr_abbr?: string }>(`/users/${encodeURIComponent(username)}`, token);
  return profile.curr_abbr || null;
}

/** The copies in the collector's collection (Discogs' "All" folder, id 0), duplicates counted. */
export async function getCollectionCount(username: string, token: string): Promise<number> {
  const folder = await discogsGet<{ count: number }>(
    `/users/${encodeURIComponent(username)}/collection/folders/0`,
    token,
  );
  return folder.count;
}

export async function getWantlistCount(username: string, token: string): Promise<number> {
  const wants = await discogsGet<{ pagination: { items: number } }>(
    `/users/${encodeURIComponent(username)}/wants?per_page=1`,
    token,
  );
  return wants.pagination.items;
}

/** Takes a release off the collector's Discogs wantlist. Discogs answers 204, and 404 when it was not on it, which is the same outcome. */
export async function deleteWantlistItem(username: string, releaseId: number, token: string): Promise<void> {
  try {
    await discogsRequest<void>("DELETE", `/users/${encodeURIComponent(username)}/wants/${releaseId}`, token);
  } catch (err) {
    if (!(err instanceof DiscogsNotFoundError)) throw err;
  }
}

/**
 * Adds a release to the user's Discogs wantlist (`201` with the new want). Adding one already on it
 * answers the same, so a retried job does no harm.
 */
export function addWantlistItem(username: string, releaseId: number, token: string): Promise<DiscogsListItem> {
  return discogsRequest<DiscogsListItem>("PUT", `/users/${encodeURIComponent(username)}/wants/${releaseId}`, token);
}

/** Items per page of the wantlist and collection listings (Discogs' maximum). */
export const LIST_PAGE_SIZE = 100;

/** One page (from 1) of the collector's wantlist, `LIST_PAGE_SIZE` items to a page. */
export function getWantlistPage(username: string, page: number, token: string) {
  return discogsGet<DiscogsWantlistResponse>(
    `/users/${encodeURIComponent(username)}/wants?page=${page}&per_page=${LIST_PAGE_SIZE}`,
    token,
  );
}

/** One page (from 1) of the collector's collection, every folder ("All", id 0), `LIST_PAGE_SIZE` items to a page. */
export function getCollectionPage(username: string, page: number, token: string) {
  return discogsGet<DiscogsCollectionResponse>(
    `/users/${encodeURIComponent(username)}/collection/folders/0/releases?page=${page}&per_page=${LIST_PAGE_SIZE}`,
    token,
  );
}

export function getRelease(releaseId: number, token: string) {
  return discogsGet<DiscogsRelease>(`/releases/${releaseId}`, token);
}

/** A Discogs user's public profile: a seller's rating, avatar and how many items they list. */
export function getUserProfile(username: string, token: string) {
  return discogsGet<DiscogsUserProfile>(`/users/${encodeURIComponent(username)}`, token);
}

/** One page (from 1) of a seller's marketplace inventory, 100 listings to a page, in the given sort. */
export function getInventory(
  username: string,
  page: number,
  scan: { sort: string; order: string },
  token: string,
) {
  return discogsGet<DiscogsInventoryPage>(
    `/users/${encodeURIComponent(username)}/inventory?page=${page}&per_page=100&sort=${scan.sort}&sort_order=${scan.order}`,
    token,
  );
}

export function getMaster(masterId: number, token: string) {
  return discogsGet<DiscogsMaster>(`/masters/${masterId}`, token);
}

function getMasterVersionsPage(masterId: number, page: number, token: string) {
  return discogsGet<DiscogsMasterVersionsResponse>(
    `/masters/${masterId}/versions?page=${page}&per_page=100`,
    token,
  );
}

/**
 * The id of the first release Discogs returns for a free-text search, or null when it finds none.
 * Only releases are asked for (`type=release`), so a master or an artist never comes first.
 */
export async function searchFirstReleaseId(query: string, token: string): Promise<number | null> {
  const res = await discogsGet<{ results?: { id: number; type?: string }[] }>(
    `/database/search?type=release&per_page=1&q=${encodeURIComponent(query)}`,
    token,
  );
  const first = res.results?.find((result) => result.type === undefined || result.type === "release");
  return first ? first.id : null;
}

/** Walks every page of /masters/{id}/versions, returns all sibling release ids. */
export async function getAllMasterVersionReleaseIds(masterId: number, token: string): Promise<number[]> {
  const ids: number[] = [];
  let page = 1;
  let totalPages = 1;

  do {
    const res = await getMasterVersionsPage(masterId, page, token);
    ids.push(...res.versions.map((v) => v.id));
    totalPages = res.pagination.pages;
    page += 1;
  } while (page <= totalPages);

  return ids;
}
