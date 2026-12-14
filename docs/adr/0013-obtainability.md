# Obtainability is judged from the master's other versions and stored per release

A collector looking for rare, expensive vinyl wants to see first the ones whose music they have a chance of getting another way: a CD or digital version to buy or find, or a cheaper pressing. `obtainableFirst` on `GET /releases` (now `GET /releases/deck`) orders by `releases.obtainability` ahead of the chosen sort and keeps vinyl only (the CD being the expensive one is of no interest).

## The levels

| Level | Another version under the same master... |
| --- | --- |
| `digital` (0) | is on CD or File |
| `reissued` (1) | is a reissue, repress or remaster (any format), or a vinyl of a later year (both years known) |
| `noSign` (2) | none of those, or there is no master |

- Versions that are unofficial, on CDr or marked missing count for nothing. CDr runs are often as hard to get as the vinyl.
- A release's own formats and tags give it nothing: an expensive repress is not easier to get for being one.
- Three levels rather than a score, so ten represses do not outrank one CD.

## What it deliberately leaves out

Prices of the other versions (most are unknown, and the collector judges the price), whether their tracklists match (title matching is unreliable), and digital stores: Discogs lists no File version for much music that Bandcamp sells, so `noSign` does not mean there is none. Bandcamp checks stay a wantlist feature. A reissue is itself taken as a hint of a digital release.

## Stored, not computed per query

The level depends on every other version of the master, too much to work out while sorting millions of rows, so it is a column. The importer sets it after the load (`refreshObtainability`), migration `0046` backfilled it, and an enrichment fetch brings the release's master up to date, and its old one if it moved, as does marking a release missing (`refreshReleaseObtainability`). Anything else that writes releases has to call one of these. Only stored releases count, so a reissue newer than the data dump is unknown until something fetches it.

The column has no index, so with `obtainableFirst` the list sorts every match instead of walking the sort's index, which costs about as much as `-rarity` does. An index on the level would serve only one of the sorts.
