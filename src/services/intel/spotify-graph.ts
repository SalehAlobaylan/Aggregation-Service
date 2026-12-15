/**
 * Spotify Podcast Source Intelligence Graph contributor (Plan 02).
 *
 * Queries Plan 01's `spotify.podcast_search` seeded from approved podcast show
 * titles, attempts RSS resolution via iTunes lookup + Arabic show fingerprint
 * matching, and flags unresolved Spotify-only shows as `playback_acquirable: false`.
 */
import { executeCapability } from '../../providers/index.js';
import { itunesSearch } from '../itunes-search.js';
import { canonicalSourceKey } from '../../utils/canonical-source-key.js';
import { isSameArabicShow } from '../discovery/show-dedupe.js';
import type { GraphEdge } from './pagerank.js';

export interface SpotifyGraphCandidate {
    domain: string;
    canonicalKey: string;
    feedUrl: string;
    cocitation: number;
    via: 'spotify';
    sampleTitles: { title: string }[];
    feedHealth: Record<string, unknown>;
}

export async function buildSpotifyGraph(
    seedShowNames: string[],
    country = 'SA',
): Promise<{ edges: GraphEdge[]; candidates: SpotifyGraphCandidate[] }> {
    const edges: GraphEdge[] = [];
    const candidates: SpotifyGraphCandidate[] = [];
    const seen = new Set<string>();

    for (const seed of seedShowNames.slice(0, 6)) {
        const env = await executeCapability<
            { query: string; limit: number },
            { shows: Array<{ id: string; name: string; publisher?: string | null; description?: string | null; image_url?: string | null; total_episodes?: number | null }> }
        >({
            capability: 'spotify.podcast_search',
            input: { query: seed, limit: 8 },
            triggerSource: 'source_graph_spotify',
        });
        if (env.status !== 'ok' || !env.payload) continue;

        for (const show of env.payload.shows) {
            if (!show.id || !show.name) continue;
            let resolvedRss: string | null = null;
            if (itunesSearch.isEnabled()) {
                try {
                    const it = await itunesSearch.searchPodcasts(show.name, 5, country);
                    const match = it.results.find(
                        (r) => r.feedUrl && isSameArabicShow({ title: r.collectionName, publisher: r.artistName }, { title: show.name, publisher: show.publisher }),
                    );
                    if (match?.feedUrl) resolvedRss = match.feedUrl;
                } catch {
                    // leave unresolved
                }
            }

            const canonicalKey = resolvedRss ? canonicalSourceKey(resolvedRss) : `sp:show:${show.id}`;
            if (!canonicalKey || seen.has(canonicalKey)) continue;
            seen.add(canonicalKey);

            const feedUrl = resolvedRss ?? `https://open.spotify.com/show/${show.id}`;
            edges.push({ from: `pod:seed:${seed.toLowerCase()}`, to: `pod:${canonicalKey}`, weight: 1 });
            candidates.push({
                domain: show.name,
                canonicalKey,
                feedUrl,
                cocitation: 1,
                via: 'spotify',
                sampleTitles: [{ title: show.name }],
                feedHealth: {
                    items_count: show.total_episodes ?? 0,
                    parse_ok: Boolean(resolvedRss),
                    last_item_at: null,
                    image: show.image_url ?? undefined,
                    bio: show.description ?? show.name,
                    spotify_show_id: show.id,
                    playback_acquirable: Boolean(resolvedRss),
                },
            });
        }
    }

    return { edges, candidates };
}
