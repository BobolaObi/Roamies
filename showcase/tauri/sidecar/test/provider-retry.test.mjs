import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { canReplayTools } from '../claudecode.mjs';
import { ApiChat } from '../chat.mjs';
import { promptEvents, stallMs, stallWatch } from '../agentstream.mjs';
import { limitFrom } from '../limits.mjs';

// Run the actual Gemini adapter and retry loop without contacting a provider or waiting for backoff.
const original = globalThis.fetch;
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1800000000000 });
try {
  for (const [status, delay, kind] of [[503, null, 'busy'], [429, null, 'limit'], [429, '45s', 'limit']]) {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return Response.json({ error: { code: status, message: status === 429 ? 'Too many requests' : 'Service unavailable',
        ...(delay ? { status: 'RESOURCE_EXHAUSTED', details: [{ retryDelay: delay }] } : {}) } }, { status });
    };
    const agent = new ApiChat({ provider: 'gemini', model: 'gemini-3.8-flash', system: 'Test', tools: [], toolSearch: true,
      transformContext: msgs => msgs, resolveCredentials: async () => ({ apiKey: 'fixture' }) });
    const user = new AbortController(), start = Date.now();
    await assert.rejects(async () => {
      for await (const e of promptEvents(agent, 'Open my browser', user.signal)) {
        if (e.type === 'retry') setImmediate(() => { if (agent.running) mock.timers.tick(e.delayMs); });
      }
    }, err => limitFrom(err)?.kind === kind);
    assert.equal(agent.running, false);
    assert.equal(user.signal.aborted, false);
    assert.equal(calls, delay ? 1 : 2);
    assert.equal(Date.now() - start, delay ? 0 : 2000);
    await new Promise(resolve => setImmediate(resolve));
  }
  for (const [provider, ms] of [['gemini', 20000], ['local', 45000]]) {
    const ctl = new AbortController();
    const watch = stallWatch(stallMs(provider), () => ctl.abort());
    watch.event({ type: 'tool_call_start', toolCallId: 'a' });
    mock.timers.tick(120000);
    assert.equal(ctl.signal.aborted, false, 'do not interrupt approvals');
    watch.event({ type: 'tool_call_end', toolCallId: 'a' });
    mock.timers.tick(ms - 1);
    watch.event({ type: 'retry' });
    assert.equal(ctl.signal.aborted, false);
    mock.timers.tick(1);
    assert.equal(ctl.signal.aborted, true, 'retries do not extend the silence limit');
    watch.stop();
  }
} finally {
  mock.timers.reset();
  globalThis.fetch = original;
}

assert.ok(canReplayTools([]));
assert.ok(canReplayTools(['read_window', 'take_screenshot', 'read_file', 'web_search']));
for (const name of ['open', 'act_in_app', 'write_file', 'draw', 'unknown']) {
  assert.equal(canReplayTools(['read_window', name, 'web_search']), false, `never replay ${name}`);
}

const retry = { type: 'retry', reason: 'provider_error', delayMs: 1000 };
const events = [retry, { type: 'turn_end', stopReason: 'tool_use' }, { type: 'tool_call_start' }, { type: 'tool_call_end' }, retry, { type: 'text_delta', text: 'Done' }];
const agent = { prompt() { return { then() {}, async *[Symbol.asyncIterator]() { yield* events; } }; } };
assert.deepEqual(await Array.fromAsync(promptEvents(agent, 'Look and explain')), events, 'a new model call gets its own retry');
