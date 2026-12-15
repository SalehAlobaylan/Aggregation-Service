/**
 * Reddit Source Intelligence Graph contributor (Plan 02).
 *
 * Fetches recent posts from curated/seed Arabic subreddits via Plan 01's
 * `reddit.subreddit_posts` capability mesh, extracts outbound Arabic news
 * domains and YouTube channel links into Personalized PageRank edges, and
 * emits Reddit subreddit candidates (`kind: 'reddit'`).
 */
import { executeCapability, type RedditPostsOutput, type RedditSubredditInput } from '../../providers/index.js';
import type { GraphEdge } from './pagerank.js';

const IGNORED_DOMAINS = new Set([
    'reddit.com', 'old.reddit.com', 'redd.it', 'i.redd.it', 'v.redd.it',
    'imgur.com', 'i.imgur.com', 'giphy.com', 'tenor.com', 'youtube.com',
    'youtu.be', 'x.com', 'twitter.com', 't.me', 'tiktok.com', 'instagram.com',
]);

const YT_CHANNEL_RE = /youtube\.com\/channel\/(UC[0-9A-Za-z_-]{22})/i;
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>")]+/gi;

export const DEFAULT_ARABIC_SUBREDDITS = ['saudiarabia', 'arabs', 'arabtech', 'saudiprofessionals'];

export interface RedditGraphResult {
    edges: GraphEdge[];
    newsDomains: Map<string, number>;
    youtubeChannelIds: Set<string>;
    redditCandidates: Array<{
        subreddit: string;
        cocitation: number;
        sampleTitles: { title: string }[];
        feedHealth: Record<string, unknown>;
    }>;
}

export function extractOutboundSignalsFromRedditPosts(
    subreddit: string,
    posts: RedditPostsOutput['posts'],
): { edges: GraphEdge[]; newsDomains: Map<string, number>; youtubeChannelIds: Set<string> } {
    const edges: GraphEdge[] = [];
    const newsDomains = new Map<string, number>();
    const youtubeChannelIds = new Set<string>();
    const fromNode = `rd:r/${subreddit.toLowerCase()}`;

    for (const p of posts) {
        const urls: string[] = [];
        if (p.url && /^https?:\/\//i.test(p.url)) urls.push(p.url);
        const text = `${p.title ?? ''} ${p.selftext ?? ''} ${p.body ?? ''}`;
        for (const m of text.matchAll(URL_IN_TEXT_RE)) {
            urls.push(m[0]);
        }

        for (const rawUrl of urls) {
            const ytMatch = rawUrl.match(YT_CHANNEL_RE);
            if (ytMatch?.[1]) {
                youtubeChannelIds.add(ytMatch[1]);
                edges.push({ from: fromNode, to: `yt:${ytMatch[1]}`, weight: 1 });
                continue;
            }
            try {
                const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
                if (!host || IGNORED_DOMAINS.has(host)) continue;
                newsDomains.set(host, (newsDomains.get(host) ?? 0) + 1);
                edges.push({ from: fromNode, to: host, weight: 1 });
            } catch {
                // skip malformed URL
            }
        }
    }

    return { edges, newsDomains, youtubeChannelIds };
}

export async function buildRedditGraph(
    subreddits: string[] = DEFAULT_ARABIC_SUBREDDITS,
): Promise<RedditGraphResult> {
    const edges: GraphEdge[] = [];
    const newsDomains = new Map<string, number>();
    const youtubeChannelIds = new Set<string>();
    const redditCandidates: RedditGraphResult['redditCandidates'] = [];

    for (const rawSub of subreddits.slice(0, 8)) {
        const sub = rawSub.replace(/^\/?r\//i, '').trim().toLowerCase();
        if (!sub) continue;

        const env = await executeCapability<RedditSubredditInput, RedditPostsOutput>({
            capability: 'reddit.subreddit_posts',
            input: { subreddit: sub, sortBy: 'hot', limit: 25 },
            triggerSource: 'source_graph_reddit',
        });
        if (env.status !== 'ok' || !env.payload) continue;

        const extracted = extractOutboundSignalsFromRedditPosts(sub, env.payload.posts);
        edges.push(...extracted.edges);
        for (const [d, c] of extracted.newsDomains) {
            newsDomains.set(d, (newsDomains.get(d) ?? 0) + c);
        }
        for (const ytId of extracted.youtubeChannelIds) {
            youtubeChannelIds.add(ytId);
        }

        const sampleTitles = env.payload.posts
            .map((p) => p.title.trim())
            .filter(Boolean)
            .slice(0, 10)
            .map((title) => ({ title }));

        if (sampleTitles.length > 0) {
            redditCandidates.push({
                subreddit: sub,
                cocitation: extracted.newsDomains.size + extracted.youtubeChannelIds.size,
                sampleTitles,
                feedHealth: {
                    items_count: env.payload.posts.length,
                    parse_ok: true,
                    last_item_at: null,
                },
            });
        }
    }

    return { edges, newsDomains, youtubeChannelIds, redditCandidates };
}
