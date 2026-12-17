/**
 * Social Content Normalizer
 * Normalizes Reddit and Twitter content to ContentItem schema
 */
import { dedupService } from '../services/dedup.service.js';
import type { RawFetchedItem } from '../fetchers/types.js';
import type { Normalizer, NormalizedItem } from './types.js';
import type { ContentType, SourceType } from '../queues/schemas.js';

export const socialNormalizer: Normalizer = {
    contentType: 'COMMENT', // Default, but will be determined by source
    sourceTypes: ['REDDIT', 'TWITTER', 'TIKTOK', 'INSTAGRAM'],

    normalize(item: RawFetchedItem): NormalizedItem {
        // Generate idempotency key
        const idempotencyKey = dedupService.generateIdempotencyKey(
            item.url,
            item.title,
            item.publishedAt
        );

        // Determine content type based on source
        let contentType: ContentType = 'COMMENT';
        let contentFormat: string | null = null;
        let contentLanguage: 'ar' | 'en' | null = null;
        let sourceProvenance: Record<string, unknown> | null = null;
        let companionAudioUrl: string | null = null;
        let companionAudioDurationSec: number | null = null;
        let isVerifiedOfficialSource: boolean | undefined;
        let sharedAudioId: string | null = null;
        let slideGallery: NormalizedItem['slideGallery'] = null;
        let source: SourceType = item.sourceType;
        let sourceName = 'Unknown';

        if (item.sourceType === 'TWITTER') {
            contentType = 'TWEET';
            sourceName = (item.metadata.authorUsername as string) || item.author || 'Twitter';
        } else if (item.sourceType === 'REDDIT') {
            contentType = 'COMMENT';
            sourceName = `r/${item.metadata.subreddit as string}` || 'Reddit';
        } else if (item.sourceType === 'TIKTOK' || item.sourceType === 'INSTAGRAM') {
            const routeClass = item.metadata.shortFormRouteClass;
            // Only long spoken pods are legal Pods video units. Spoken news
            // dispatches emit canonical type='NEWS' + format='DISPATCH', and
            // OCR'd carousel explainers emit type='NEWS' + format='CAROUSEL'.
            if (routeClass === 'long_spoken_pod') {
                contentType = 'VIDEO';
            } else if (routeClass === 'spoken_news_dispatch') {
                contentType = 'NEWS';
                contentFormat = 'DISPATCH';
            } else if (routeClass === 'carousel_explainer') {
                contentType = 'NEWS';
                contentFormat = 'CAROUSEL';
            } else {
                contentType = 'ARTICLE';
            }
            sourceName =
                (item.metadata.authorHandle as string) ||
                item.author ||
                (item.sourceType === 'TIKTOK' ? 'TikTok' : 'Instagram');

            const rawLang = item.metadata.language;
            if (rawLang === 'ar' || rawLang === 'en') {
                contentLanguage = rawLang;
            }
            if (
                item.metadata.sourceProvenance &&
                typeof item.metadata.sourceProvenance === 'object'
            ) {
                sourceProvenance = item.metadata.sourceProvenance as Record<string, unknown>;
            }
            if (typeof item.metadata.companionAudioUrl === 'string' && item.metadata.companionAudioUrl) {
                companionAudioUrl = item.metadata.companionAudioUrl;
            }
            if (
                typeof item.metadata.companionAudioDurationSec === 'number' &&
                item.metadata.companionAudioDurationSec > 0
            ) {
                companionAudioDurationSec = Math.round(item.metadata.companionAudioDurationSec);
            }
            if (typeof item.metadata.isVerifiedOfficialSource === 'boolean') {
                isVerifiedOfficialSource = item.metadata.isVerifiedOfficialSource;
            }
            if (typeof item.metadata.sharedAudioId === 'string' && item.metadata.sharedAudioId.trim()) {
                sharedAudioId = item.metadata.sharedAudioId.trim();
            }
            if (Array.isArray(item.metadata.slideGallery) && item.metadata.slideGallery.length > 0) {
                slideGallery = item.metadata.slideGallery as NormalizedItem['slideGallery'];
            }
        }

        // Build engagement metadata
        const engagementMetadata: Record<string, unknown> = {};
        if (item.engagement) {
            engagementMetadata.likes = item.engagement.likes;
            engagementMetadata.shares = item.engagement.shares;
            engagementMetadata.comments = item.engagement.comments;
            engagementMetadata.views = item.engagement.views;
            engagementMetadata.score = item.engagement.score;
        }

        return {
            idempotencyKey,
            type: contentType,
            format: contentFormat,
            source,
            // Embedding write-back is the readiness gate for every text item.
            status: 'PENDING',

            title: item.title.substring(0, 255), // Limit title length
            bodyText: item.content || null,
            excerpt: item.excerpt || null,
            contentLanguage,

            author: item.author || null,
            sourceName,
            sourceFeedUrl: null,

            mediaUrl: null,
            thumbnailUrl: item.thumbnailUrl || null,
            originalUrl: item.url,
            durationSec: typeof item.duration === 'number' ? item.duration : null,

            sourceProvenance,
            companionAudioUrl,
            companionAudioDurationSec,
            isVerifiedOfficialSource,
            sharedAudioId,
            slideGallery,

            topicTags: extractTags(item),
            metadata: {
                ...item.metadata,
                engagement: engagementMetadata,
                fetchedAt: item.fetchedAt,
            },

            publishedAt: item.publishedAt ? new Date(item.publishedAt) : null,
        };
    },
};

/**
 * Extract topic tags from social content
 */
function extractTags(item: RawFetchedItem): string[] {
    const tags: string[] = [];

    // From Reddit flair
    if (item.metadata.flairText) {
        tags.push(item.metadata.flairText as string);
    }

    // From Reddit subreddit
    if (item.metadata.subreddit) {
        tags.push(item.metadata.subreddit as string);
    }

    // From spoken dispatch or carousel entities
    for (const entityList of [item.metadata.dispatchEntities, item.metadata.carouselEntities]) {
        if (Array.isArray(entityList)) {
            for (const ent of entityList) {
                if (typeof ent === 'string' && ent.trim()) {
                    tags.push(ent.trim());
                }
            }
        }
    }

    // Extract hashtags from Twitter content
    if (item.sourceType === 'TWITTER' && item.content) {
        const hashtags = item.content.match(/#\w+/g);
        if (hashtags) {
            tags.push(...hashtags.map(h => h.substring(1)));
        }
    }

    // Limit to reasonable number
    return [...new Set(tags)].slice(0, 10);
}
