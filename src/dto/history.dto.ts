import type { ReleaseDetailDto } from "./release-detail.dto";

/** The decision a release card got; none while it was only viewed. */
export type HistoryDecision = "faded" | "wantlist" | "blind_buy" | "passed";

/** One release card the collector was shown: `GET /history`. */
export interface HistoryItemDto {
  release: ReleaseDetailDto;
  /** When the card was last shown (ISO 8601). */
  viewedAt: string;
  /**
   * The decision the release stands under now, read from the fades, the wantlist, blind buys and
   * passes in that order of precedence; null when it has none (viewed only).
   */
  decision: HistoryDecision | null;
  /** When that decision was made (ISO 8601); null without a decision or when no time is known. */
  decidedAt: string | null;
}

export interface HistoryPageDto {
  /** Newest view first. */
  items: HistoryItemDto[];
  /** Pass as `cursor` for the next page; null on the last one. */
  nextCursor: string | null;
}
