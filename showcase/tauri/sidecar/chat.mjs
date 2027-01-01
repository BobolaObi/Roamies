import { Agent } from '@kenkaiiii/gg-agent';
import { z } from 'zod';
import { forDisk, isUserRequest } from './store.mjs';

// Keep common tools one call away; the model can fetch the other schemas by name.
export const CHAT_TOOLS = new Set(['read_file', 'read_window', 'take_screenshot', 'act_in_app', 'open', 'web_search', 'remember_commitment', 'update_commitment']);
// Batch expiry so a small tool call doesn't invalidate the cached conversation on every turn.
const TOOL_BATCH_CHARS = 16_000;
export const resultText = (c) => (typeof c === 'string' ? c : c.map((p) => (p.type === 'text' ? p.text : `[${p.type}]`)).join('\n'));

const excerpt = (s, n) => s.length <= n ? s : `${s.slice(0, n * 3 / 4)} … [excerpt] … ${s.slice(-n / 4)}`;

// Only project completed tool traffic. Never edit the local transcript or an in-flight tool exchange.
export function chatHistory(messages) {
  let cut = 0, size = 0, turn = 0, turnSize = 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (isUserRequest(m)) {
      // Retire whole requests together. Keep the latest one intact if it fits on its own.
      if (turnSize > TOOL_BATCH_CHARS) {
        cut = i;
        size = 0;
      } else if (size + turnSize > TOOL_BATCH_CHARS) {
        cut = turn;
        size = turnSize;
      } else size += turnSize;
      turn = i;
      turnSize = 0;
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === 'tool_call') turnSize += JSON.stringify(p.args ?? {}).length;
        if (p.type === 'tool_result') turnSize += resultText(p.content).length;
      }
    }
  }
  if (!cut) return messages;
  return messages.map((m, i) => {
    if (i >= cut || !['assistant', 'tool'].includes(m.role) || !Array.isArray(m.content)) return m;
    return { ...m, content: m.content.map(toolPreview) };
  });
}

function toolPreview(p) {
  if (p.type === 'tool_result') {
    const text = resultText(p.content), preview = excerpt(text, p.isError ? 600 : 200);
    return preview === text ? p : { ...p, content: preview };
  }
  if (p.type !== 'tool_call') return p;
  const args = JSON.stringify(p.args ?? {});
  if (args.length <= 320) return p;
  // A drawing's narration can be the only answer the user heard.
  const beats = p.name === 'draw' && p.args?.beats;
  const say = Array.isArray(beats) ? beats.map((b) => b?.say).filter(Boolean) : [];
  return { ...p, args: say.length ? { say } : { excerpt: excerpt(args, 240) } };
}

export const LOAD_TOOLS = 'load_tools';

export function wantsDrawing(content) {
  const text = Array.isArray(content) ? content.find(p => p.type === 'text')?.text : content;
  return /\b(draw(?:ing)?|diagrams?|sketch|flow ?charts?|mind ?maps?|charts?|graphs?|plots?|timelines?|infographics?|visuali[sz](?:e|ation)|illustrate|annotate|circle|highlight|point (?:at|to|out)|show me (?:how|where)|explain|teach me|compare|how (?:do|does) .+ work)\b/i.test(text ?? '');
}

// gg-agent refreshes its tool map each model call. Append the real tools, never a proxy executor.
function catalog(all, drawing = false) {
  const tools = all.filter(t => CHAT_TOOLS.has(t.name));
  const draw = drawing && all.find(t => t.name === 'draw');
  if (draw) tools.push(draw);
  const extra = new Map(all.filter(t => !tools.includes(t)).map(t => [t.name, t]));
  if (extra.size) tools.push({
    name: LOAD_TOOLS,
    description: `Load additional tools for this request. Choose names from the list, then call the loaded tools.${draw ? '' : ' For charts, maps, explanations or screen annotations load draw.'} Loading alone performs no action.`,
    parameters: z.object({ names: z.array(z.enum([...extra.keys()])).min(1).max(8) }),
    execute: async ({ names }) => {
      for (const name of names) {
        const tool = extra.get(name);
        if (tool && !tools.includes(tool)) tools.push(tool);
      }
      return `Available now: ${names.join(', ')}. Call the tools to perform the task.`;
    },
  });
  const base = tools.length;
  return { tools, reset: () => { tools.length = base; } };
}

function withoutLookups(messages) {
  const ids = new Set();
  return messages.flatMap(m => {
    if (!Array.isArray(m.content) || (m.role !== 'assistant' && m.role !== 'tool')) return [m];
    const content = m.content.filter(p => {
      if (p.type === 'tool_call' && p.name === LOAD_TOOLS) { ids.add(p.id); return false; }
      return p.type !== 'tool_result' || !ids.delete(p.toolCallId);
    });
    if (content.length === m.content.length) return [m];
    return content.some(p => p.type !== 'thinking') ? [{ ...m, content }] : [];
  });
}

// Strict local templates reject consecutive requests after a failed or cancelled turn (#300).
function localHistory(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'user' && out.at(-1)?.role === 'user') {
      out.push({ role: 'assistant', content: [{ type: 'text', text: '[No reply was recorded.]' }] });
    }
    out.push(m);
  }
  return out;
}

// gg-agent replaces its internal transcript with transformContext's output. Save the original
// exchanges separately and append only the current request, including during an interrupted save.
export class ApiChat extends Agent {
  #before;
  #menu;
  #drawing;
  constructor({ toolSearch, ...options }) {
    const menu = toolSearch ? catalog(options.tools) : null;
    super({
      ...options, tools: menu?.tools ?? options.tools,
      transformContext: (msgs, opts) => {
        if (menu && msgs.length && isUserRequest(msgs.at(-1))) msgs = withoutLookups(msgs);
        const fitted = options.transformContext(msgs, opts);
        return options.provider === 'local' ? localHistory(fitted) : fitted;
      },
    });
    this.#menu = menu;
    if (menu) this.#drawing = catalog(options.tools, true);
  }
  prompt(content, words = content) {
    if (this.running) throw new Error('Agent is already running');
    this.#before = [...forDisk(this.getMessages()), { role: 'user', content }];
    if (this.#menu) {
      const menu = wantsDrawing(words) ? this.#drawing : this.#menu;
      menu.reset();
      this.options.tools = menu.tools;
    }
    return super.prompt(content);
  }
  getMessages() {
    const view = super.getMessages();
    if (!this.#before) return view;
    const last = view.findLastIndex(isUserRequest);
    return last < 0 ? [...this.#before] : [...this.#before, ...withoutLookups(view.slice(last + 1))];
  }
}
