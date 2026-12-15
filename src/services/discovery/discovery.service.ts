/**
 * Discovery orchestration: search → resolve feeds → validate → score → dedupe →
 * cap. Returns candidates ready to POST to CMS for admin review.
 */
import { logger } from '../../observability/logger.js';
import { canonicalSourceKey } from '../../utils/canonical-source-key.js';
import { getSearchProvider } from './search-provider.js';
import { resolveFeeds } from './feed-resolver.js';
import { validateFeed } from './validator.js';
import { scoreConfidence } from './scorer.js';
import { searchYouTubeChannels, searchYouTubePodcasts, fetchYouTubeChannel } from '../../ai/enrichment-client.js';
import { executeCapability } from '../../providers/index.js';
import { itunesSearch } from '../itunes-search.js';
import { computeChannelOutlierMetrics } from './outlier-metrics.js';
import { arabicShowFingerprint, isSameArabicShow } from './show-dedupe.js';
import type { DiscoveryProfileInput, SuggestionCandidate } from './types.js';

/**
 * Discover Arabic/topic podcasts on Spotify via Plan 01 `spotify.podcast_search`,
 * resolving to RSS via Apple iTunes where possible and flagging unresolved
 * Spotify-only shows as `playback_acquirable: false` (blocked from CMS approval).
 */
export async function discoverSpotifyPodcasts(
    profile: DiscoveryProfileInput,
    seen: Set<string>,
    seenFingerprints: Set<string>,
    maxSuggestions: number,
): Promise<SuggestionCandidate[]> {
    const out: SuggestionCandidate[] = [];
    const country = (profile.languages ?? []).includes('ar') ? 'SA' : 'US';
    const queries = (profile.keywords && profile.keywords.length > 0 ? profile.keywords : [profile.name]).slice(0, 3);

    for (const q of queries) {
        if (out.length >= maxSuggestions) break;
        const env = await executeCapability<
            { query: string; limit: number },
            { shows: Array<{ id: string; name: string; publisher?: string | null; description?: string | null; image_url?: string | null; total_episodes?: number | null }> }
        >({
            capability: 'spotify.podcast_search',
            input: { query: q, limit: 10 },
            triggerSource: 'media_finding_spotify',
        });
        if (env.status !== 'ok' || !env.payload) continue;

        for (const show of env.payload.shows) {
            if (out.length >= maxSuggestions) break;
            if (!show.id || !show.name) continue;
            const fp = arabicShowFingerprint(show.name, show.publisher);
            if (fp && seenFingerprints.has(fp)) continue;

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

            if (resolvedRss) {
                const validated = await validateFeed(resolvedRss, profile.recencyDays).catch(() => null);
                if (validated) {
                    const canonicalKey = canonicalSourceKey(validated.finalUrl);
                    if (canonicalKey && !seen.has(canonicalKey)) {
                        seen.add(canonicalKey);
                        if (fp) seenFingerprints.add(fp);
                        const titles = validated.sampleItems.map((s) => s.title);
                        out.push({
                            name: show.name || validated.title || canonicalKey,
                            type: 'PODCAST',
                            feedUrl: validated.finalUrl,
                            siteUrl: `https://open.spotify.com/show/${show.id}`,
                            imageUrl: show.image_url ?? validated.imageUrl,
                            language: validated.language,
                            canonicalKey,
                            confidence: scoreConfidence(profile.keywords ?? [], titles, validated.health),
                            health: {
                                ...validated.health,
                                spotify_show_id: show.id,
                                playback_acquirable: true,
                            },
                            sampleItems: validated.sampleItems,
                            discoveredVia: 'spotify',
                        });
                        continue;
                    }
                }
            }

            const spKey = `sp:show:${show.id}`;
            if (seen.has(spKey)) continue;
            seen.add(spKey);
            if (fp) seenFingerprints.add(fp);
            const health = {
                items_count: show.total_episodes ?? 0,
                last_item_at: null,
                parse_ok: false,
                image: show.image_url ?? undefined,
                bio: show.description ?? show.name,
                spotify_show_id: show.id,
                playback_acquirable: false,
            };
            out.push({
                name: show.name,
                type: 'PODCAST',
                feedUrl: `https://open.spotify.com/show/${show.id}`,
                imageUrl: show.image_url ?? undefined,
                canonicalKey: spKey,
                confidence: scoreConfidence(profile.keywords ?? [], [show.name], health),
                health,
                sampleItems: [{ title: show.name }],
                discoveredVia: 'spotify',
            });
        }
    }

    return out;
}

export async function runDiscovery(profile: DiscoveryProfileInput): Promise<SuggestionCandidate[]> {
    const provider = getSearchProvider(profile);
    const isMedia = (profile.category ?? 'news') === 'media';
    const suggestionType: SuggestionCandidate['type'] = isMedia ? 'PODCAST' : 'RSS';
    const maxSuggestions = profile.maxSuggestionsPerRun && profile.maxSuggestionsPerRun > 0
        ? profile.maxSuggestionsPerRun
        : 10;

    const sites = await provider.search(profile);
    logger.info('Discovery search returned sites', { profile: profile.name, count: sites.length, via: provider.via });

    const out: SuggestionCandidate[] = [];
    const seen = new Set<string>();
    const seenHosts = new Set<string>(); // one feed per host (kills /feed vs /rss dupes)
    const seenFingerprints = new Set<string>(); // cross-platform Arabic show dedupe

    // Media (podcasts): iTunes returns feed URLs directly, so validate them in
    // PARALLEL batches. A deep keyword result set (40-50 shows) would otherwise
    // serialize through the news loop below into a multi-minute run.
    if (isMedia) {
        const BATCH = 6;
        const feedUrls = [...new Set(sites.map((s) => s.siteUrl))];
        const titleByUrl = new Map(sites.map((s) => [s.siteUrl, s.title]));
        for (let i = 0; i < feedUrls.length && out.length < maxSuggestions; i += BATCH) {
            const batch = feedUrls.slice(i, i + BATCH);
            const results = await Promise.all(batch.map(async (u) => {
                const pre = canonicalSourceKey(u);
                if (!pre || seen.has(pre)) return null;
                try {
                    const v = await validateFeed(u, profile.recencyDays);
                    return v ? { u, v, pre } : null;
                } catch {
                    return null;
                }
            }));
            for (const r of results) {
                if (!r || out.length >= maxSuggestions) continue;
                const canonicalKey = canonicalSourceKey(r.v.finalUrl);
                if (seen.has(canonicalKey)) continue;
                seen.add(r.pre);
                seen.add(canonicalKey);
                const fp = arabicShowFingerprint(titleByUrl.get(r.u) || r.v.title || '');
                if (fp) seenFingerprints.add(fp);
                const titles = r.v.sampleItems.map((s) => s.title);
                out.push({
                    name: titleByUrl.get(r.u) || r.v.title || canonicalKey,
                    type: 'PODCAST',
                    feedUrl: r.v.finalUrl,
                    siteUrl: r.u,
                    imageUrl: r.v.imageUrl,
                    language: r.v.language,
                    canonicalKey,
                    confidence: scoreConfidence(profile.keywords ?? [], titles, r.v.health),
                    health: r.v.health,
                    sampleItems: r.v.sampleItems,
                    discoveredVia: 'itunes',
                });
            }
        }
        const spotifyOut = await discoverSpotifyPodcasts(profile, seen, seenFingerprints, Math.max(4, Math.floor(maxSuggestions / 2))).catch(() => []);
        for (const sp of spotifyOut) {
            if (out.length >= maxSuggestions) break;
            out.push(sp);
        }
    }

    for (const site of (isMedia ? [] : sites)) {
        if (out.length >= maxSuggestions) break;

        let feeds;
        try {
            feeds = await resolveFeeds(site.siteUrl);
        } catch (error) {
            logger.debug('Feed resolution skipped', { siteUrl: site.siteUrl, error: error instanceof Error ? error.message : String(error) });
            continue;
        }

        for (const feed of feeds) {
            if (out.length >= maxSuggestions) break;

            const preKey = canonicalSourceKey(feed.feedUrl);
            if (!preKey || seen.has(preKey)) continue;
            seen.add(preKey);

            let validated;
            try {
                validated = await validateFeed(feed.feedUrl, profile.recencyDays);
            } catch (error) {
                logger.debug('Feed validation skipped', { feedUrl: feed.feedUrl, error: error instanceof Error ? error.message : String(error) });
                continue;
            }
            if (!validated) continue;

            const canonicalKey = canonicalSourceKey(validated.finalUrl);
            if (canonicalKey !== preKey) {
                if (seen.has(canonicalKey)) continue;
                seen.add(canonicalKey);
            }

            // One feed per host — collapses the same NEWS outlet exposed at /feed
            // and /rss (e.g. sport360). Skipped for media: podcast hosts
            // (anchor.fm, megaphone, libsyn…) carry thousands of distinct shows,
            // so per-host dedup would wrongly collapse them to one candidate.
            let host = '';
            try { host = new URL(validated.finalUrl).hostname.replace(/^www\./, ''); } catch { /* keep */ }
            if (host && !isMedia) {
                if (seenHosts.has(host)) continue;
                seenHosts.add(host);
            }

            const titles = validated.sampleItems.map((s) => s.title);
            const confidence = scoreConfidence(profile.keywords ?? [], titles, validated.health);

            let hostname = site.siteUrl;
            try {
                hostname = new URL(site.siteUrl).hostname;
            } catch {
                // keep raw
            }

            out.push({
                name: site.title || validated.title || feed.title || hostname,
                type: suggestionType,
                feedUrl: validated.finalUrl,
                siteUrl: site.siteUrl,
                imageUrl: validated.imageUrl,
                language: validated.language,
                canonicalKey,
                confidence,
                health: validated.health,
                sampleItems: validated.sampleItems,
                discoveredVia: provider.via,
            });
        }
    }

    // Media profiles ALSO discover YouTube channels by topic (the InnerTube
    // keyword net), symmetric with iTunes podcasts — on its own budget so
    // podcasts don't crowd it out. Degrades to empty if Enrichment is down.
    if (isMedia) {
        const queries = profile.keywords && profile.keywords.length > 0 ? profile.keywords : [profile.name];
        // Arabic-first roster: for an Arabic profile, drop channels with no Arabic
        // in their title/recent videos. Semantic relevance can't filter language
        // (Qwen is multilingual), so an English channel like "Primitive Technology"
        // would otherwise rank high for تقنية.
        const wantArabic = (profile.languages ?? []).includes('ar');
        const hasArabic = (t: string) => /[؀-ۿ]/.test(t);

        // 1. Gather distinct candidate channels. Two nets:
        //    (a) podcast-intent search ("بودكاست <topic>") — the primary fix:
        //        plain keyword search returns videos whose OWNERS are the famous
        //        podcast networks (إذاعة ثمانية, Mics مايكس, إذاعة مختلف …), which
        //        the channels-only search never surfaced. Podcast-tagged first.
        //    (b) the generic channel net — catches non-podcast media channels.
        const candIds: { id: string; fallbackTitle: string | null; podcast: boolean }[] = [];
        const ytSeen = new Set<string>();
        const baseQueries = queries.slice(0, 3);
        const podcastQueries = baseQueries.map((q) => (wantArabic ? `بودكاست ${q}` : `${q} podcast`));
        for (const q of podcastQueries) {
            let channels;
            try {
                channels = await searchYouTubePodcasts(q, { limit: 8 });
            } catch (error) {
                logger.debug('YouTube podcast search skipped', { q, error: error instanceof Error ? error.message : String(error) });
                continue;
            }
            for (const ch of channels) {
                if (!ch.channel_id || ytSeen.has(ch.channel_id) || seen.has(`yt:${ch.channel_id}`)) continue;
                ytSeen.add(ch.channel_id);
                candIds.push({ id: ch.channel_id, fallbackTitle: ch.title, podcast: true });
            }
        }
        for (const q of baseQueries.slice(0, 2)) {
            let channels;
            try {
                channels = await searchYouTubeChannels(q, { limit: 6 });
            } catch (error) {
                logger.debug('YouTube search skipped', { q, error: error instanceof Error ? error.message : String(error) });
                continue;
            }
            for (const ch of channels) {
                if (!ch.channel_id || ytSeen.has(ch.channel_id) || seen.has(`yt:${ch.channel_id}`)) continue;
                ytSeen.add(ch.channel_id);
                candIds.push({ id: ch.channel_id, fallbackTitle: ch.title, podcast: false });
            }
        }

        // 2. Fetch channel details in PARALLEL batches — each InnerTube call is
        //    ~0.8s, so serial fetching dominated the run. Cap the pool (podcast
        //    candidates are first, so they're kept). Then gate + score.
        const pool = candIds.slice(0, 24);
        const BATCH = 5;
        for (let i = 0; i < pool.length; i += BATCH) {
            if (out.filter((o) => o.type === 'YOUTUBE').length >= maxSuggestions) break;
            const batch = pool.slice(i, i + BATCH);
            const infos = await Promise.all(batch.map((cc) => fetchYouTubeChannel(cc.id).catch(() => null)));
            for (let j = 0; j < infos.length; j++) {
                const info = infos[j];
                if (!info || !info.exists || !info.channel_id) continue;
                const titles = info.videos.map((v) => v.title.trim()).filter(Boolean);
                if (titles.length < 3) continue;
                if (wantArabic && !hasArabic(titles.join(' ') + ' ' + (info.title ?? ''))) continue;
                const canonicalKey = `yt:${info.channel_id}`;
                if (seen.has(canonicalKey)) continue;
                seen.add(canonicalKey);
                const outlierMetrics = computeChannelOutlierMetrics(
                    info.videos.map((v, idx) => ({
                        id: (v as { id?: string; video_id?: string }).id ?? (v as { video_id?: string }).video_id ?? String(idx),
                        views: (v as { views?: number; view_count?: number }).views ?? (v as { view_count?: number }).view_count,
                        durationSec: (v as { duration_sec?: number }).duration_sec,
                    })),
                    info.subscribers || undefined,
                );
                const health = {
                    items_count: titles.length,
                    last_item_at: null,
                    parse_ok: true,
                    ...(outlierMetrics.status === 'available'
                        ? {
                              outlier_hit_rate: outlierMetrics.outlierHitRate ?? undefined,
                              breakout_ratio: outlierMetrics.breakoutRatio ?? undefined,
                              outlier_sample_size: outlierMetrics.sampleSize,
                              channel_median_views: outlierMetrics.channelMedianViews ?? undefined,
                          }
                        : {}),
                };
                out.push({
                    name: info.title || batch[j].fallbackTitle || info.channel_id,
                    type: 'YOUTUBE',
                    feedUrl: `https://www.youtube.com/channel/${info.channel_id}`,
                    imageUrl: info.image_url ?? undefined,
                    canonicalKey,
                    confidence: scoreConfidence(profile.keywords ?? [], titles, health),
                    outlierHitRate: outlierMetrics.outlierHitRate ?? undefined,
                    breakoutRatio: outlierMetrics.breakoutRatio ?? undefined,
                    outlierSampleSize: outlierMetrics.status === 'available' ? outlierMetrics.sampleSize : undefined,
                    health: {
                        ...health,
                        subscribers: info.subscribers || undefined,
                        image: info.image_url ?? undefined,
                        bio: info.title ?? undefined,
                        audio_first: info.audio_first,
                        category: info.category ?? undefined,
                        duration_sec: info.top_duration_sec || undefined,
                        is_podcast: batch[j].podcast || undefined,
                    },
                    sampleItems: titles.slice(0, 10).map((t) => ({ title: t })),
                    discoveredVia: 'youtube-search',
                });
            }
        }
    }

    out.sort((a, b) => b.confidence - a.confidence);
    // Media returns both nets (podcasts + YouTube); double the cap so one platform
    // doesn't squeeze out the other in the review queue.
    return out.slice(0, isMedia ? maxSuggestions * 2 : maxSuggestions);
}
