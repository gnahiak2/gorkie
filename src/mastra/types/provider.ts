import { z } from 'zod';

export const modelProviderSchema = z.enum(['commandcode', 'deepseek']);

export type ModelProvider = z.infer<typeof modelProviderSchema>;
