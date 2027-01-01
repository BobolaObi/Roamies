// gg-agent also rejects a stream's result promise when a request fails. Nothing awaits it while we iterate,
// so Node treats it as unhandled and exits. The error still reaches the caller through the events.
export function agentEvents(stream) {
  const events = stream[Symbol.asyncIterator](); // claim the events first so then() doesn't drain them
  stream.then(undefined, () => {});
  return events;
}

// Cancel only the provider attempt: user Stop and model handoff must remain distinct.
export async function* promptEvents(agent, content, signal, words = content) {
  const stop = new AbortController();
  agent.setSignal?.(signal ? AbortSignal.any([signal, stop.signal]) : stop.signal);
  let failure, retried = false;
  try {
    for await (const e of agentEvents(agent.prompt(content, words))) {
      if (e.type === 'turn_end' || e.type === 'tool_call_end') retried = false;
      if (e.type === 'retry' && ['rate_limit', 'overloaded', 'provider_error', 'stream_stall', 'empty_response'].includes(e.reason)) {
        if (retried || e.delayMs > 2000) {
          const reason = e.reason === 'rate_limit' ? 'Rate limit reached' : e.reason === 'stream_stall' ? 'Connection timed out' : 'Service unavailable';
          failure = new Error(`${reason} (${e.reason})`);
          stop.abort();
        }
        retried = true;
      }
      if (!failure || e.type === 'retry') yield e;
    }
  } catch (err) {
    throw signal?.aborted ? err : failure ?? err;
  }
  if (failure && !signal?.aborted) throw failure;
}

export const stallMs = provider => provider === 'local' ? 45_000 : 20_000;

/** Calls onStall once nothing has arrived for `ms`. A tool running (it may be waiting on the user) pauses it. */
export function stallWatch(ms, onStall) {
  const tools = new Set();
  let timer = null, done = false;
  const arm = () => {
    clearTimeout(timer); timer = null;
    if (!done && !tools.size) timer = setTimeout(() => { done = true; onStall(); }, ms);
  };
  arm();
  return {
    event(e) {
      if (e?.type === 'tool_call_start') tools.add(e.toolCallId);
      else if (e?.type === 'tool_call_end') tools.delete(e.toolCallId);
      if (e?.type !== 'retry') arm();
    },
    stop() { done = true; clearTimeout(timer); },
  };
}
