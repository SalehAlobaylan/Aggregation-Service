/**
 * Plan 05 — Social Pulse Sweep Worker (lazy factory, opt-in via CMS policy).
 *
 * Intentionally exports a lazy factory with zero top-level worker/timer
 * construction to comply with worker-role-topology invariants.
 */

import { runSocialPulseSweep } from '../services/social-pulse.js';

export interface SocialPulseSweepJobData {
    tenantId?: string;
    youtubeVideoIds?: string[];
    subreddits?: string[];
}

export function createSocialPulseSweepProcessor() {
    return async (data: SocialPulseSweepJobData) => {
        return runSocialPulseSweep(data);
    };
}
