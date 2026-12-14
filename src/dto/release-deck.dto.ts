import type { ReleaseDetailDto } from "./release-detail.dto";

/** A batch of Explore's deck: `GET /releases/deck`. */
export interface ReleaseDeckDto {
  /** Up to `limit` releases, in deck order, each with everything a release card shows. */
  items: ReleaseDetailDto[];
  /** Pass as `cursor` for the next batch; null once the deck has run out. */
  nextCursor: string | null;
  /** The Shuffle start the batch was read from (picked when none was given); null for the other sorts. */
  start: number | null;
}

/** `GET /releases/count`: how many releases the deck of a selection holds. */
export interface ReleaseCountDto {
  total: number;
}
