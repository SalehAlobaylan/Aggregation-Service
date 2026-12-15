import { describe, expect, it } from 'vitest';
import {
    clusterDemandSignals,
    containsRawPII,
    normalizeCommentNewsItem,
    scrubSocialPII,
} from '../../src/services/social-pulse.js';

describe('social-pulse (Plan 05 PII absence, clustering & Pods quarantine)', () => {
    it('scrubs @handles, u/users, emails, Saudi phone numbers, and URLs with zero PII leakage', () => {
        const dirtyComments = [
            'تواصلوا مع @khaled_sa أو عبر https://example.com/spam حول الذكاء الاصطناعي',
            'u/saudi_listener says email founder@wahb.dev or call +966501234567',
            'رقمي الشخصي 0551234567 نريد حلقة عن اقتصاد البودكاست',
        ];

        for (const raw of dirtyComments) {
            const clean = scrubSocialPII(raw);
            expect(containsRawPII(clean)).toBe(false);
            expect(clean).not.toContain('@khaled_sa');
            expect(clean).not.toContain('u/saudi_listener');
            expect(clean).not.toContain('founder@wahb.dev');
            expect(clean).not.toContain('+966501234567');
            expect(clean).not.toContain('0551234567');
            expect(clean).not.toContain('https://');
        }
    });

    it('clusters semantically similar demand signals across YouTube, Reddit, and TikTok at cosine >= 0.78', () => {
        const aiVec1 = [0.9, 0.4, 0.1, 0.0];
        const aiVec2 = [0.88, 0.44, 0.12, 0.0];
        const aiVec3 = [0.91, 0.38, 0.09, 0.0];
        const sportsVec = [0.0, 0.0, 0.1, 0.99];

        const clusters = clusterDemandSignals([
            { cleanText: 'نريد حلقة عن الذكاء الاصطناعي في التعليم', platform: 'youtube', intent: 'asked_for', embedding: aiVec1, engagement: 80 },
            { cleanText: 'ممكن حلقة عن الذكاء الاصطناعي بالمدارس السعودية', platform: 'reddit', intent: 'asked_for', embedding: aiVec2, engagement: 45 },
            { cleanText: 'تكلموا عن الذكاء الاصطناعي والتعليم', platform: 'tiktok', intent: 'asked_for', embedding: aiVec3, engagement: 120 },
            { cleanText: 'نريد تغطية الدوري السعودي', platform: 'youtube', intent: 'asked_for', embedding: sportsVec, engagement: 10 },
        ]);

        expect(clusters).toHaveLength(2);
        expect(clusters[0]!.mention_count).toBe(3);
        expect(clusters[0]!.source_platform_count).toBe(3);
        expect(clusters[0]!.source_platforms).toEqual(['reddit', 'tiktok', 'youtube']);
        expect(clusters[0]!.sanitized_examples.every((ex) => !containsRawPII(ex))).toBe(true);
        expect(clusters[1]!.mention_count).toBe(1);
    });

    it('normalizes comment news strictly as type=NEWS format=COMMENT with media_url=null (Pods quarantine)', () => {
        const item = normalizeCommentNewsItem({
            title: 'نقاش @user حول إطلاق نموذج عربي جديد https://t.co/abc',
            bodyText: 'تعليقات واسعة من u/dev1 حول سرعة التبني في السوق',
            platform: 'reddit',
            originalUrl: 'https://reddit.com/r/saudiarabia/comments/abc',
        });
        expect(item.type).toBe('NEWS');
        expect(item.format).toBe('COMMENT');
        expect(item.media_url).toBeNull();
        expect(containsRawPII(item.title)).toBe(false);
        expect(containsRawPII(item.body_text)).toBe(false);
    });
});
