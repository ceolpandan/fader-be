import type { releases } from "../db/schema";
import type { DiscogsMaster } from "../types/discogs-api";
import type { MasterDetailDto } from "./master-detail.dto";
import { shownPrice } from "./price";
import type { ReleaseDetailDto } from "./release-detail.dto";

export function mapReleaseRowToDto(row: typeof releases.$inferSelect): ReleaseDetailDto {
  return {
    id: row.id,
    title: row.title,
    year: row.year,
    country: row.country,
    thumb: row.thumb,
    numForSale: row.numForSale,
    ...shownPrice(row.lowestPrice, row.lowestPriceCurrency),
    genres: row.genres,
    styles: row.styles,
    formats: row.formats,
    masterId: row.masterId,
    ratingAverage: row.ratingAverage,
    ratingCount: row.ratingCount,
    versionCount: row.versionCount,
    enriched: row.enrichedAt !== null,
    artists: row.artists,
    labels: row.labels,
    tracklist: row.tracklist,
    videos: row.videos.map(({ src, ...rest }) => ({ uri: src, ...rest })),
  };
}

export function mapMasterToDto(raw: DiscogsMaster): MasterDetailDto {
  return { ...raw };
}
