import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock'

// Spike (Mastra 1.91): agent.generate(..., { structuredOutput: { schema } }) on this mock works
// without jsonPromptInjection: the loop calls doGenerate, and a JSON text reply is parsed and
// validated into `.object`. So `{ object }` is served as JSON text.

export type FakeReply = { object: unknown } | { text: string } | { toolCall: { name: string; args: object } } | { error: string }
export type FakeCall = { prompt: string; system: string; tools: string[]; step: number }

const counts = new Map<string, number>()
export const calls = (id: string) => counts.get(id) ?? 0
export const totalCalls = () => [...counts.values()].reduce((a, b) => a + b, 0)
export const resetCalls = () => counts.clear()

const textOf = (content: any): string =>
  typeof content === 'string'
    ? content
    : content
        .map((p: any) => (p.type === 'text' ? p.text : p.type === 'tool-result' ? JSON.stringify(p.output) : ''))
        .join('\n')

// `id` (default 'fake') is the key `calls(id)` counts under; tests pass the agent id.
export function fakeModel(script: (call: FakeCall) => FakeReply | Promise<FakeReply>, id = 'fake'): MastraLanguageModelV2Mock {
  let n = 0
  const doGenerate = async (options: any) => {
      counts.set(id, calls(id) + 1)
      const prompt: any[] = options.prompt
      const signal: AbortSignal | undefined = options.abortSignal
      const aborted = new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }))
      const reply = await Promise.race([aborted, script({
        system: prompt.filter((m) => m.role === 'system').map((m) => m.content).join('\n'),
        prompt: prompt.filter((m) => m.role !== 'system').map((m) => textOf(m.content)).join('\n'),
        tools: (options.tools ?? []).map((t: any) => t.name),
        step: prompt.filter((m) => m.role === 'assistant').length,
      })])
      if ('error' in reply) throw new Error(reply.error)
      const content =
        'toolCall' in reply
          ? [{ type: 'tool-call', toolCallId: `call-${++n}`, toolName: reply.toolCall.name, input: JSON.stringify(reply.toolCall.args) }]
          : [{ type: 'text', text: 'object' in reply ? JSON.stringify(reply.object) : reply.text }]
      return {
        content,
        finishReason: 'toolCall' in reply ? 'tool-calls' : 'stop',
        usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 },
        warnings: [],
      }
  }
  return new MastraLanguageModelV2Mock({
    modelId: id,
    doGenerate: doGenerate as any,
    // Streaming callers (the scorer judge) get the same reply as one stream.
    doStream: (async (options: any) => {
      const r = await doGenerate(options)
      const parts = r.content.flatMap((c: any) =>
        c.type === 'text' ? [{ type: 'text-start', id: '1' }, { type: 'text-delta', id: '1', delta: c.text }, { type: 'text-end', id: '1' }] : [c])
      const chunks = [{ type: 'stream-start', warnings: [] }, ...parts, { type: 'finish', finishReason: r.finishReason, usage: r.usage }]
      return { stream: new ReadableStream({ start: (ctl) => (chunks.forEach((c) => ctl.enqueue(c)), ctl.close()) }) }
    }) as any,
  })
}
