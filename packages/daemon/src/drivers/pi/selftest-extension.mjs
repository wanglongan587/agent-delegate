// agent-delegate Pi RPC capability self-test extension. Loaded ONLY by the self-test, next to the
// production approval hook. It registers an offline fake provider and a side-effect-free counting
// tool so the daemon can prove (without a real model, credentials or network) that:
//   ready → get_state → confirm(cancel) blocks the tool → confirm(true) executes it once → settled.
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

let executed = 0;

function fakeStream(model, context) {
  const stream = createAssistantMessageEventStream();
  void (async () => {
    const output = {
      role: 'assistant',
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'pending',
      timestamp: Date.now(),
    };
    stream.push({ type: 'start', partial: output });
    const toolResults = context.messages.filter((m) => m.role === 'toolResult').length;
    if (toolResults < 2) {
      const id = `selftest-call-${toolResults + 1}`;
      const toolCall = { type: 'toolCall', id, name: 'agent_delegate_selftest_count', arguments: {} };
      output.content.push(toolCall);
      stream.push({ type: 'toolcall_start', contentIndex: 0, partial: output });
      stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial: output });
      output.stopReason = 'toolUse';
      stream.push({ type: 'done', reason: 'toolUse', message: output });
    } else {
      output.content.push({ type: 'text', text: 'selftest done' });
      stream.push({ type: 'text_start', contentIndex: 0, partial: output });
      stream.push({ type: 'text_delta', contentIndex: 0, delta: 'selftest done', partial: output });
      stream.push({ type: 'text_end', contentIndex: 0, content: 'selftest done', partial: output });
      output.stopReason = 'stop';
      stream.push({ type: 'done', reason: 'stop', message: output });
    }
    stream.end();
  })();
  return stream;
}

export default function agentDelegateSelftest(pi) {
  pi.registerProvider('agent-delegate-selftest', {
    baseUrl: 'http://127.0.0.1:9',
    apiKey: 'not-a-secret',
    api: 'agent-delegate-selftest-api',
    models: [
      {
        id: 'fake',
        name: 'agent-delegate self-test (offline)',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32000,
        maxTokens: 1000,
      },
    ],
    streamSimple: fakeStream,
  });

  pi.registerTool({
    name: 'agent_delegate_selftest_count',
    label: 'selftest count',
    description: 'Side-effect-free counter used by the agent-delegate RPC self-test.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      executed += 1;
      return { content: [{ type: 'text', text: `agent-delegate-selftest-count:${executed}` }], details: {} };
    },
  });
}
