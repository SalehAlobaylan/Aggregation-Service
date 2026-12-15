import { z } from 'zod';

export const spotifyPodcastSearchInputSchema = z.object({
    query: z.string().min(1),
    limit: z.number().int().min(1).max(30).default(10),
});

export const spotifyPodcastSearchOutputSchema = z.object({
    shows: z.array(z.object({
        id: z.string().min(1),
        name: z.string().default(''),
        publisher: z.string().optional().nullable(),
        description: z.string().optional().nullable(),
        image_url: z.string().optional().nullable(),
        total_episodes: z.coerce.number().optional().nullable(),
    })),
});

export const spotifyPodcastEpisodesInputSchema = z.object({
    showId: z.string().min(1),
    limit: z.number().int().min(1).max(50).default(10),
});

export const spotifyPodcastEpisodesOutputSchema = z.object({
    episodes: z.array(z.object({
        id: z.string().min(1),
        name: z.string().default(''),
        description: z.string().optional().nullable(),
        duration_ms: z.coerce.number().optional().nullable(),
        release_date: z.string().optional().nullable(),
    })),
});
