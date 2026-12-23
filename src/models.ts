import type { MastraModelConfig } from '@mastra/core/llm'
import { ModelRouterEmbeddingModel } from '@mastra/core/llm'
import { createOpenRouter } from '@openrouter/ai-sdk-provider'
import { config } from './config'

const openrouter = () => createOpenRouter({ apiKey: config.openrouterApiKey })

// Mutable test seam: tests replace these factories with fakes.
export const models = {
  agent(_id: string): MastraModelConfig {
    return openrouter()(config.agentModel, { usage: { include: true } })
  },
  detector(): MastraModelConfig {
    return openrouter()(config.agentModel, { usage: { include: true } })
  },
  // A scorer's judge has no providerOptions, so the routing lives on the model instance.
  judge(): MastraModelConfig {
    return openrouter()(config.judgeModel, {
      provider: { order: [config.judgeProvider], allow_fallbacks: false },
      reasoning: { effort: 'none' },
    })
  },
  embedder(): ModelRouterEmbeddingModel {
    return new ModelRouterEmbeddingModel({ providerId: 'openrouter', modelId: config.embeddingModel, apiKey: config.openrouterApiKey })
  },
}
