import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { resolveToolSchema } from '@kenkaiiii/gg-ai';
import { leanTools } from '../lean.mjs';

process.env.ROAMIES_HANDS = 'mock-hands';
process.env.HYPRLAND_INSTANCE_SIGNATURE = 'mock';
const { createTools, typedAddress } = await import('../tools.mjs');
const platform = process.platform, exec = cp.execFile;
const calls = [];
cp.execFile = (cmd, args, options, cb) => {
  if (cmd === 'mock-hands' && args[0] === 'open') {
    const target = options.env.ROAMIES_OPEN;
    calls.push([cmd, target, options.env.ROAMIES_OPEN_APP]);
    if (target === 'UnknownOutcome') return cb(null, '', '');
    const missing = target === 'StartMenuOnly';
    cb(null, JSON.stringify({ ok: !missing, missing }), '');
  } else if (cmd === 'mock-hands') {
    calls.push([args[0], options.timeout]);
    cb(new Error('timeout'), '', '');
  } else {
    calls.push(cmd === 'powershell' ? [cmd, options.env.ROAMIES_OPEN, options.env.ROAMIES_OPEN_APP] : [cmd, ...args]);
    cb(null, '', '');
  }
  return {};
};
syncBuiltinESMExports();
const set = value => Object.defineProperty(process, 'platform', { value });
try {
  for (const os of ['win32', 'darwin', 'linux']) {
    set(os);
    let allowed = true;
    const tools = leanTools(createTools({ allowActions: () => allowed, ui() {} }).tools);
    const act = tools.find(t => t.name === 'act_in_app');
    const open = tools.find(t => t.name === 'open');
    const actions = resolveToolSchema(act).properties.steps.items.properties.do.enum;
    assert.ok(actions.includes('open_tab'));
    for (const name of ['tab', 'close_tab', 'move_tab', 'workspace', 'workspace_create', 'workspace_rename']) {
      assert.equal(actions.includes(name), os === 'linux');
      assert.equal(act.description.includes(` ${name} (`), os === 'linux', name);
    }
    const app = createTools({ ui: ({ e }) => {
      if (e?.type === 'draw') {
        assert.equal(e.win, null);
        app.ink.started(e.id, e.seg, false);
      }
    } });
    const draw = app.tools.find(t => t.name === 'draw');
    await assert.rejects(draw.execute({ beats: [{ say: 'Hi', marks: [{ kind: 'note', text: 'Test' }] }] }, { toolCallId: 'd1' }), /couldn't be displayed/);
    assert.deepEqual(calls.splice(0), [['locate', 900]], 'a frozen window never holds up placement for two minutes');
    assert.equal(app.ink.describe(), '', 'failed cards are not reported in the next turn');
    if (os === 'linux') continue;
    const win = os === 'win32';
    const tab = { do: 'open_tab', url: 'example.org' };
    const run = (...steps) => act.execute(act.parameters.parse({ target: win ? 'Microsoft Edge' : 'Safari', steps }), {});
    await run(tab, { ...tab, url: 'https://example.org/path?x=1&y=2' });
    for (const url of ['https://example.org', 'https://example.org/path?x=1&y=2']) {
      assert.deepEqual(calls.shift(), win ? ['mock-hands', url, 'msedge.exe'] : ['open', '-a', 'Safari', url]);
    }
    await assert.rejects(run(tab, { ...tab, url: 'file:///tmp/no' }), /web address/);
    await assert.rejects(run({ ...tab, workspace: 'Work' }), /workspace/);
    await assert.rejects(run({ ...tab, url: 'chrome.exe' }), /web address/);
    allowed = false;
    await assert.rejects(run(tab), /switched off/);
    assert.equal(calls.length, 0);
    if (win) {
      for (const target of ['notepad.exe', 'Chrome.EXE', 'example.org/download.exe', 'https://example.org/file.exe']) await open.execute({ target });
      assert.deepEqual(calls.splice(0).map(c => c[1]), ['notepad.exe', 'Chrome.EXE', 'https://example.org/download.exe', 'https://example.org/file.exe']);
      await open.execute({ target: 'StartMenuOnly' });
      assert.deepEqual(calls.splice(0).map(c => c[0]), ['mock-hands', 'powershell']);
      await assert.rejects(open.execute({ target: 'UnknownOutcome' }), /No response/);
      assert.deepEqual(calls.splice(0).map(c => c[0]), ['mock-hands'], 'never launch twice on an uncertain result');
      const go = text => typedAddress('Chrome', [{ do: 'key', key: 'ctrl+l' }, { do: 'type', text }, { do: 'key', key: 'enter' }]);
      assert.equal(go('example.org'), 'example.org');
      assert.equal(go('chrome.exe'), null);
    }
  }
} finally {
  set(platform);
  cp.execFile = exec;
  syncBuiltinESMExports();
}
