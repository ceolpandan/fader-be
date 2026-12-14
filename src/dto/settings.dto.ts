import type { Theme } from "../db/schema";

/** The signed-in user's settings; a setting the user never changed holds its default. */
export interface SettingsDto {
  theme: Theme;
  /** The most haves a release can have and still be ranked by the rarity sort. */
  rarityHaveMax: number;
}

/** Any subset of the settings; the ones left out stay as they are. */
export type UpdateSettingsRequestDto = Partial<SettingsDto>;

/**
 * The Explore query the user last browsed, without the leading `?`; empty when they never browsed
 * or last cleared every filter. `/explore` with no params opens it.
 */
export interface LastSelectionDto {
  query: string;
}
