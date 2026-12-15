import type { FastifyInstance } from 'fastify';
import { config } from '../../config/index.js';

// Configuration evidence only: never contact an upstream source or expose keys.
export function sourceCapabilities(enrichmentReady: boolean) {
    const monidConfigured = Boolean(config.monidApiKey);
    const telegramReady = Boolean(
        config.telegramApiId && config.telegramApiHash && config.telegramSessionString,
    );
    const twitterApiReady = Boolean(process.env.TWITTER_BEARER_TOKEN);
    const youtubeApiReady = Boolean(process.env.YOUTUBE_API_KEY);
    const redditOAuthReady = Boolean(
        process.env.REDDIT_CLIENT_ID && process.env.REDDIT_CLIENT_SECRET,
    );

    return {
        checked_at: new Date().toISOString(),
        monid_configured: monidConfigured,
        providers: {
            RSS: {
                ready: true,
                native_ready: true,
                native_label: 'Direct RSS/Atom',
                official_api_ready: false,
            },
            PODCAST: {
                ready: true,
                native_ready: true,
                native_label: 'Direct Podcast RSS',
                official_api_ready: false,
            },
            YOUTUBE: {
                ready: true,
                native_ready: true,
                native_label: 'YouTube RSS + yt-dlp',
                official_api_ready: youtubeApiReady,
                official_api_label: 'YouTube Data API v3',
                monid_capability: 'youtube.channel_videos',
            },
            WEBSITE: {
                ready: enrichmentReady,
                reason: enrichmentReady ? undefined : 'enrichment_unavailable',
                native_ready: enrichmentReady,
                native_label: 'Scrapling (Enrichment)',
                official_api_ready: false,
                monid_capability: 'web.extract',
            },
            TWITTER: {
                ready: enrichmentReady,
                reason: enrichmentReady ? undefined : 'enrichment_unavailable',
                native_ready: enrichmentReady,
                native_label: 'Enrichment Scraper',
                official_api_ready: twitterApiReady,
                official_api_label: 'X API v2',
                monid_capability: 'x.user_tweets',
            },
            TWITTER_API: {
                ready: twitterApiReady,
                reason: twitterApiReady ? undefined : 'twitter_api_not_configured',
                native_ready: false,
                native_label: 'Official API only',
                official_api_ready: twitterApiReady,
                official_api_label: 'X API v2',
            },
            TELEGRAM: {
                ready: telegramReady,
                reason: telegramReady ? undefined : 'telegram_not_configured',
                native_ready: telegramReady,
                native_label: 'Telegram MTProto',
                official_api_ready: false,
                monid_capability: 'telegram.channel_posts',
            },
            REDDIT: {
                ready: true,
                native_ready: false,
                native_label: 'None (Monid or OAuth)',
                official_api_ready: redditOAuthReady,
                official_api_label: 'Reddit OAuth API',
                monid_capability: 'reddit.subreddit_posts',
            },
        },
    };
}

export function registerSourceCapabilityRoutes(server: FastifyInstance) {
    server.get('/internal/source-capabilities', async (_request, reply) => {
        const enrichmentReady = await fetch(`${config.enrichmentBaseUrl.replace(/\/$/, '')}/ready`, { signal: AbortSignal.timeout(2000) })
            .then(response => response.ok).catch(() => false);
        reply.header('Cache-Control', 'no-store');
        return sourceCapabilities(enrichmentReady);
    });
}
