import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const docs = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/docs' }),
  schema: z.object({
    title: z.string(),
    shortTitle: z.string(),
    description: z.string(),
    track: z.enum(['feature', 'scenario']),
    category: z.string(),
    order: z.number(),
    readTime: z.string(),
    audience: z.string(),
    features: z.array(z.string()).default([]),
    costHint: z.string().optional(),
    updatedAt: z.string(),
  }),
});

export const collections = { docs };
