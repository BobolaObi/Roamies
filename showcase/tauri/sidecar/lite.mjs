import { z } from 'zod';
import { LIMITS } from './draw.mjs';
import { leanTools } from './lean.mjs';

// Lite mode (#73): a lighter agent for small and local models (a ~4B model can't drive the full Roamies). A short
// prompt, a few flat tools, a short history and few steps; asked for what only the full Roamies does, it says so
// instead of trying. Cards stay: a reply with "- " points already shows on one, with no tool.
export const LITE_TOOLS = new Set(['remember_commitment', 'update_commitment', 'snooze_reminder', 'list_commitments', 'show_list', 'forget_fact', 'open', 'web_search', 'about_roamies']);
export const LITE_BUDGET = 12_000; // tokens of history sent each request (the full agent: up to 120k)
export const LITE_TURNS = 6; // model calls a request may take (the full agent: 24)

// Only generate cards from labels and numbers. Never pass model-supplied marks or actions through.
export function liteTools(tools) {
  const lite = tools.filter(t => LITE_TOOLS.has(t.name));
  const draw = tools.find(t => t.name === 'draw');
  if (!draw) return lite;
  const [diagram] = leanTools([{
    name: 'draw', description: 'Show a flow diagram from labels in order. For a bar chart also give one value per label.',
    parameters: z.object({ title: z.string().min(1).max(60).optional(), labels: z.array(z.string().trim().min(1).max(30)).min(2).max(LIMITS.bars), values: z.array(z.number().nonnegative()).max(LIMITS.bars).optional() }),
    executionMode: 'sequential',
    execute: async ({ title, labels, values }, ctx) => {
      if (values && values.length !== labels.length) throw new Error('Give one value per label.');
      const nodes = labels.map((text, i) => ({ id: String(i), text }));
      const mark = values ? { kind: 'bars', title, bars: labels.map((label, i) => ({ label, value: values[i] })) }
        : { kind: 'flow', title, nodes, links: nodes.slice(1).map(({ id }, i) => ({ from: nodes[i].id, to: id })) };
      return draw.execute(draw.parameters.parse({ beats: [{ say: '', marks: [mark] }] }), ctx);
    },
  }]);
  return [...lite, diagram];
}

const STYLE_TEXT = 'Small bubbles: 1 to 3 short sentences, light markdown (**bold**, `code`, [links](https://…)). Lists or steps: one sentence then 3 to 6 short "- " lines: they show on a card.';
const STYLE_VOICE = 'You talk out loud: 1 to 3 short plain sentences, no markdown, links or emoji. Points or steps below as 3 to 6 short "- " lines show on a card, not spoken.';

export const liteSystem = (o) => `You are ${o.name}, ${o.body} on ${o.user}'s screen, their desktop companion in Roamies ${o.version} by Ken Kai.
Lite mode is on for small or local models. You can chat, manage reminders and tasks, remember facts, open apps, sites, files and folders, search the web and draw flow diagrams and bar charts with draw.
You can't see or read the screen, click or type in apps, point, draw other pictures, read or write files, run commands or send agents. If asked, don't try it and don't pretend: say briefly that Lite mode is on and switching Lite mode off on the Model page in ${o.panel} restores this (best with a capable model).
${o.voice ? STYLE_VOICE : STYLE_TEXT}
Answer first, then stop. Use tools only as needed, one step at a time. Claim success only from results. <live-state> gives time, list and memory. For Roamies questions call about_roamies.
Personality: ${o.style ?? 'warm, funny, a little cheeky.'} In your own way, encourage ${o.user} to start and keep commitments.`;
