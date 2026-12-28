import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { Context } from '@deepseek-ai/cordis';
import { createRequire } from 'node:module';

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
const defaults = { enabled: true, maxRetries: 5, initialDelayMs: 5000, maxDelayMs: 30000 };
const clone = value => JSON.parse(JSON.stringify(value));
const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...tree.children.flatMap(nodes)];
const text = tree => typeof tree === 'string' ? tree : tree?.children?.map(text).join('') ?? '';

// Deliberately small React test double: run the actual registered Card and Editor,
// keep hooks per component, and inspect rendered props without a browser or DOM.
function fakeReact() {
  let active;
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(initial) {
      const owner = active;
      const i = owner.cursor++;
      if (!(i in owner.hooks)) owner.hooks[i] = typeof initial === 'function' ? initial() : initial;
      const set = value => { owner.hooks[i] = typeof value === 'function' ? value(owner.hooks[i]) : value; };
      owner.setters[i] = set;
      return [owner.hooks[i], set];
    },
    useRef(initial) { return React.useState(() => ({ current: initial }))[0]; },
    useId() { return React.useState(() => `test-${active.cursor}`)[0]; },
    useMemo(compute, deps) {
      const owner = active;
      const i = owner.cursor++;
      const previous = owner.hooks[i];
      if (!previous || deps.some((value, index) => !Object.is(value, previous.deps[index]))) owner.hooks[i] = { deps, value: compute() };
      return owner.hooks[i].value;
    },
    useCallback(callback, deps) { return React.useMemo(() => callback, deps); },
    useEffect(effect, deps) {
      const owner = active;
      const i = owner.cursor++;
      const previous = owner.hooks[i];
      if (!previous || deps.some((value, index) => !Object.is(value, previous.deps[index]))) {
        const hook = { deps };
        owner.hooks[i] = hook;
        owner.effects.push(() => {
          previous?.cleanup?.();
          hook.cleanup = effect();
          return hook.cleanup;
        });
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const [, notify] = React.useState(0);
      React.useEffect(() => subscribe(() => notify(value => value + 1)), [subscribe]);
      const snapshot = getSnapshot();
      assert.strictEqual(snapshot, getSnapshot(), 'external-store snapshots must be stable until a publication');
      return snapshot;
    },
  };
  class Renderer {
    constructor(component, props) { Object.assign(this, { component, props, hooks: [], setters: [], effects: [], cursor: 0 }); }
    render(runEffects = true) {
      active = this;
      this.cursor = 0;
      this.tree = this.component(this.props);
      active = undefined;
      if (runEffects) this.flushEffects();
      return this.tree;
    }
    flushEffects() { return this.effects.splice(0).map(effect => effect()); }
    dispose() {
      for (const hook of this.hooks) { hook?.cleanup?.(); if (hook && typeof hook === 'object') hook.cleanup = undefined; }
    }
    async settle() { for (let i = 0; i < 4; i++) { await Promise.resolve(); this.render(); } }
  }
  return { React, Renderer };
}

test('the client can resolve each remote service under the installed Cordis key convention', async () => {
  const version = createRequire(import.meta.url)('@deepseek-ai/cordis/package.json').version;
  const separator = /^4\.[012]\./.test(version) ? '.' : ':';
  const ctx = new Context();
  let plugin;
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load({ factory }) { plugin = factory(() => fakeReact().React); } } },
  });
  try {
    for (const service of ['settings', 'credentials', 'llm']) {
      const key = `remote${separator}${service}`;
      ctx.provide(key);
      ctx.set(key, { service });
      const injected = plugin.inject.find(name => name === key || name === `remote.${service}`);
      assert.ok(injected, key);
      assert.equal(ctx.get(injected)?.service, service);
    }
  } finally { await ctx.fiber.dispose(); }
});

async function fixture({ quotaRetry, routingShield, writable = true, locale = 'en', user = {}, value = {}, mutation, interrogation } = {}) {
  const { React, Renderer } = fakeReact();
  let plugin;
  let Card;
  let dictionaries;
  const calls = { mutations: [], credentials: [], accepted: [], closed: [], interrogations: [] };
  const provider = { settingsNs: 'llm-gemini-native', displayName: 'Gemini', provider: 'gemini-native', defaultBaseURL: 'https://example.test' };
  const view = {
    ns: provider.settingsNs, revision: 17, schema: {}, base: {}, user: clone(user),
    value: { apiKeyEnv: 'GEMINI_API_KEY', baseURL: 'https://example.test', models: [{ id: 'gemini-test' }], ...value,
      ...(quotaRetry === undefined ? {} : { quotaRetry: clone(quotaRetry) }),
      ...(routingShield === undefined ? {} : { routingShield }) },
  };
  let snapshot = { status: 'ready', view: { writable, namespaces: [view] } };
  const subscribers = new Set();
  const publish = next => { snapshot = next; for (const notify of subscribers) notify(); };
  const face = {
    ensure: async () => {},
    getSnapshot: () => snapshot,
    subscribe(notify) { subscribers.add(notify); return () => subscribers.delete(notify); },
    acceptView(accepted) {
      calls.accepted.push(clone(accepted));
      publish({ ...snapshot, view: { ...snapshot.view, namespaces: snapshot.view.namespaces.map(item => item.ns === accepted.ns ? accepted : item) } });
    },
  };
  const ctx = {
    effect: run => run(),
    locale: { register: (_namespace, copy) => { dictionaries = copy; }, bind: () => key => dictionaries[locale][key] },
    slots: {
      inject: (name, callback) => { assert.equal(name, 'settings.models.provider-card'); callback(); },
      register: (options, component) => { assert.equal(options.key, 'llm-gemini-native'); Card = component; },
    },
    settingsSchema: { rehydrate: x => x, nodeAtPath: (_schema, path) => { assert.deepEqual(Array.from(path), ['models']); return { meta: { default: [{ id: 'gemini-test' }] } }; } },
    configForms: { describe: () => face },
    remote: {
      settings: {
        describe: async () => ({ ok: true, value: { writable, namespaces: [view] } }),
        mutate: async (ns, ops, revision) => {
          calls.mutations.push(clone({ ns, ops, revision }));
          if (mutation) {
            const response = await mutation(ns, ops, revision);
            if (response !== undefined) return response;
          }
          const accepted = clone(snapshot.view.namespaces.find(item => item.ns === ns));
          accepted.revision++;
          for (const op of ops) {
            if (op.op === 'set') { accepted.value[op.path[0]] = op.value; accepted.user[op.path[0]] = op.value; }
            else delete accepted.user[op.path[0]];
          }
          return { ok: true, value: accepted };
        },
      },
      credentials: { set: async (...args) => { calls.credentials.push(args); return { ok: true }; } },
      llm: { discoverModels: async (...args) => { calls.interrogations.push(args); return interrogation ? await interrogation() : { ok: true, value: [] }; } },
    },
  };
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: ({ factory }) => { plugin = factory(id => { assert.equal(id, 'react'); return React; }); } } },
    URL, console, crypto: { randomUUID: () => `row-${Math.random()}` },
  }, { filename: 'client.js' });
  plugin.apply(ctx);
  const t = key => dictionaries[locale][key];
  const card = new Renderer(Card, { ctx, t, provider, keyConfigured: true });
  // Card's pre-existing legacy DOM click hook is deliberately outside this test.
  card.render(false);
  card.setters[0](true);
  card.render(false);
  const editorElement = nodes(card.tree).find(node => typeof node.type === 'function' && node.type.name === 'Editor');
  assert.ok(editorElement, 'existing Card mounts Editor');
  const editor = new Renderer(editorElement.type, { ...editorElement.props, onClose: changed => calls.closed.push(changed) });
  editor.render();
  await editor.settle();
  const find = predicate => nodes(editor.tree).find(predicate);
  const control = key => find(node => node.props['aria-label'] === t(key) && ['input', 'select'].includes(node.type));
  const button = key => find(node => node.type === 'button' && text(node) === t(key));
  const change = (key, value) => {
    const input = control(key);
    assert.ok(input, key);
    input.props.onChange({ target: typeof value === 'boolean' ? { checked: value } : { value } });
    editor.render();
  };
  const submit = () => find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  return { card, editor, calls, control, button, change, submit, find, t, dictionaries, face, publish, subscribers };
}

async function mountedCard(mount) {
  const f = await fixture();
  f.card.setters[0](false);
  f.card.render(false);
  f.card.tree.props.ref.current = mount;
  const cleanups = f.card.flushEffects();
  f.card.render();
  return { ...f, cleanups };
}

for (const [posture, mount] of [
  ['not-yet-mounted', null],
  ['add-provider draft without a list row', { closest: () => null }],
  ['first-run setup without a native Edit button', { closest: () => ({ parentElement: { parentElement: {} }, querySelector: () => null }) }],
]) test(`Card keeps a usable settings entry for ${posture}`, async () => {
  const f = await mountedCard(mount);
  assert.equal(f.card.tree.props.hidden, false);
  const open = nodes(f.card.tree).find(node => node.type === 'button' && text(node) === f.t('geminiSettings'));
  assert.ok(open, 'slot-owned settings entry must stay visible');
  open.props.onClick();
  f.card.render();
  const editor = nodes(f.card.tree).find(node => typeof node.type === 'function' && node.type.name === 'Editor');
  assert.ok(editor, 'settings entry opens the existing editor');
  editor.props.onClose(false);
  f.card.render();
  assert.ok(nodes(f.card.tree).some(node => node.type === 'button' && text(node) === f.t('geminiSettings')));
  assert.deepEqual(f.calls.mutations, []);
});

test('saved provider cards retain native Edit behavior and release their click listener', async () => {
  const listeners = new Map();
  const target = {};
  const edit = { contains: node => node === target };
  const section = {
    addEventListener: (name, listener) => listeners.set(name, listener),
    removeEventListener: (name, listener) => { assert.strictEqual(listeners.get(name), listener); listeners.delete(name); },
    querySelectorAll: () => [],
  };
  const row = { parentElement: { parentElement: section }, querySelector: () => edit };
  const f = await mountedCard({ closest: () => row });
  assert.equal(f.card.tree.props.hidden, true);
  assert.ok(!nodes(f.card.tree).some(node => node.type === 'button' && text(node) === f.t('geminiSettings')));
  let stopped = false;
  listeners.get('click')({ target, stopPropagation() { stopped = true; } });
  f.card.render();
  assert.equal(stopped, true);
  assert.ok(nodes(f.card.tree).some(node => typeof node.type === 'function' && node.type.name === 'Editor'));
  for (const cleanup of f.cleanups) if (cleanup) cleanup();
  assert.equal(listeners.size, 0);
});

test('default retry controls live only in existing custom settings and do not materialize defaults', async () => {
  const f = await fixture();
  assert.equal(f.control('quotaRetryEnabled').props.checked, true);
  assert.equal(f.control('retryCount').props.value, '5');
  assert.equal(f.control('retryInitial').props.value, '5');
  assert.equal(f.control('retryMax').props.value, '30');
  assert.equal(f.control('retryInitial').props.step, 0.001);
  const details = f.find(node => node.type === 'details' && node.props.className === 'gn-customized');
  assert.ok(nodes(details).includes(f.control('quotaRetryEnabled')));
  await f.submit();
  assert.deepEqual(f.calls.mutations, []);
  assert.deepEqual(f.calls.credentials, []);
});

test('accepted disabled settings display seconds and disable only retry number fields', async () => {
  const f = await fixture({ quotaRetry: { enabled: false, maxRetries: 8, initialDelayMs: 1234, maxDelayMs: 25001 } });
  assert.equal(f.control('retryInitial').props.value, '1.234');
  assert.equal(f.control('retryMax').props.value, '25.001');
  for (const key of ['retryCount', 'retryInitial', 'retryMax']) assert.equal(f.control(key).props.disabled, true);
  assert.equal(f.control('quotaRetryEnabled').props.disabled, false);
  await f.submit();
  assert.deepEqual(f.calls.mutations, []);
});

test('retry-only edits emit one whole-object path with integer milliseconds and expected revision', async () => {
  const f = await fixture({
    user: { models: [{ id: 'gemini-custom' }], apiKey: 'redacted', baseURL: 'https://gateway.test' },
    value: { models: [{ id: 'gemini-custom', contextWindow: 100000, input: ['text', 'image'] }], baseURL: 'https://gateway.test' },
  });
  f.change('retryCount', '7');
  f.change('retryInitial', '1.001');
  f.change('retryMax', '2.009');
  await f.submit();
  assert.deepEqual(f.calls.mutations, [{ ns: 'llm-gemini-native', revision: 17, ops: [{ op: 'set', path: ['quotaRetry'], value: {
    enabled: true, maxRetries: 7, initialDelayMs: 1001, maxDelayMs: 2009,
  } }] }]);
  assert.deepEqual(f.calls.credentials, []);
  assert.equal(f.calls.accepted.length, 1);
  assert.deepEqual(f.calls.closed, [true]);
});

test('switch off preserves accepted numeric settings and writes only quotaRetry', async () => {
  const f = await fixture({ quotaRetry: { ...defaults, maxRetries: 9, initialDelayMs: 1500, maxDelayMs: 40000 } });
  f.change('quotaRetryEnabled', false);
  await f.submit();
  assert.deepEqual(f.calls.mutations[0].ops, [{ op: 'set', path: ['quotaRetry'], value: {
    enabled: false, maxRetries: 9, initialDelayMs: 1500, maxDelayMs: 40000,
  } }]);
});

test('reverted edits and cancel never persist retry drafts', async () => {
  const reverted = await fixture();
  reverted.change('quotaRetryEnabled', false);
  reverted.change('quotaRetryEnabled', true);
  reverted.change('retryInitial', '5.000');
  await reverted.submit();
  assert.deepEqual(reverted.calls.mutations, []);
  const cancelled = await fixture();
  cancelled.change('retryCount', '19');
  cancelled.button('cancel').props.onClick();
  assert.deepEqual(cancelled.calls.closed, [false]);
  assert.deepEqual(cancelled.calls.mutations, []);
  const reopened = await fixture();
  assert.equal(reopened.control('retryCount').props.value, '5');
});

for (const [key, values] of [
  ['retryCount', ['', '0', '21', '1.5', 'NaN', 'Infinity']],
  ['retryInitial', ['', '0.999', '300.001', '1.0001', '-1', 'Infinity']],
  ['retryMax', ['', '0.999', '300.001', '1.0001', '4.999']],
]) {
  test(`${key} rejects out-of-range, fractional-count, precision and ordering errors`, async () => {
    for (const value of values) {
      const f = await fixture();
      f.change(key, value);
      assert.equal(f.control(key).props['aria-invalid'], true, value);
      assert.equal(f.button('save').props.disabled, true, value);
      assert.ok(f.find(node => node.props.role === 'alert'), value);
      await f.submit();
      assert.deepEqual(f.calls.mutations, [], value);
    }
  });
}

test('both inclusive boundaries and equal delays save successfully', async () => {
  for (const [count, seconds, ms] of [['1', '1', 1000], ['20', '300', 300000]]) {
    const f = await fixture();
    f.change('retryCount', count);
    f.change('retryInitial', seconds);
    f.change('retryMax', seconds);
    assert.equal(f.button('save').props.disabled, false);
    await f.submit();
    assert.deepEqual(f.calls.mutations[0].ops[0].value, { enabled: true, maxRetries: Number(count), initialDelayMs: ms, maxDelayMs: ms });
  }
});

test('turning off recovers invalid number drafts so disabled fields cannot trap Save', async () => {
  const f = await fixture();
  f.change('retryInitial', '');
  f.change('quotaRetryEnabled', false);
  assert.equal(f.control('retryInitial').props.value, '5');
  assert.equal(f.button('save').props.disabled, false);
  await f.submit();
  assert.deepEqual(f.calls.mutations[0].ops[0].value, { ...defaults, enabled: false });
});

test('read-only, saving and provider fetching states disable retry controls and block submit', async () => {
  const readonly = await fixture({ writable: false });
  for (const key of ['quotaRetryEnabled', 'retryCount', 'retryInitial', 'retryMax']) assert.equal(readonly.control(key).props.disabled, true);
  await readonly.submit();
  assert.deepEqual(readonly.calls.mutations, []);

  let finish;
  const saving = await fixture({ mutation: () => new Promise(resolve => { finish = resolve; }) });
  saving.change('retryCount', '8');
  const pendingSave = saving.submit();
  saving.editor.render();
  for (const key of ['quotaRetryEnabled', 'retryCount', 'retryInitial', 'retryMax']) assert.equal(saving.control(key).props.disabled, true);
  await saving.submit();
  assert.equal(saving.calls.mutations.length, 1);
  finish({ ok: false, error: { message: 'settings-conflict' } });
  await pendingSave;

  let finishFetch;
  const fetching = await fixture({ interrogation: () => new Promise(resolve => { finishFetch = resolve; }) });
  const pendingFetch = fetching.button('fetch').props.onClick();
  fetching.editor.render();
  for (const key of ['quotaRetryEnabled', 'retryCount', 'retryInitial', 'retryMax']) assert.equal(fetching.control(key).props.disabled, true);
  await fetching.submit();
  assert.deepEqual(fetching.calls.mutations, []);
  finishFetch({ ok: true, value: { models: [] } });
  await pendingFetch;
});

test('settings conflict keeps the draft open and reports the failure without credential writes', async () => {
  const f = await fixture({ mutation: async () => ({ ok: false, error: { message: 'settings-conflict' } }) });
  f.change('retryCount', '12');
  await f.submit();
  f.editor.render();
  assert.deepEqual(f.calls.closed, []);
  assert.deepEqual(f.calls.accepted, []);
  assert.deepEqual(f.calls.credentials, []);
  assert.equal(f.control('retryCount').props.value, '12');
  assert.match(text(f.editor.tree), /settings-conflict/);
  assert.equal(f.button('save').props.disabled, false);
});

test('endpoint, credential and model edits do not populate an untouched retry section', async () => {
  const endpoint = await fixture();
  endpoint.change('endpoint', 'https://new.example.test');
  await endpoint.submit();
  assert.deepEqual(endpoint.calls.mutations[0].ops, [{ op: 'set', path: ['baseURL'], value: 'https://new.example.test' }]);
  const credential = await fixture();
  credential.change('key', 'valid-key');
  await credential.submit();
  assert.deepEqual(credential.calls.mutations, []);
  assert.deepEqual(credential.calls.credentials, [['GEMINI_API_KEY', 'valid-key']]);
  const models = await fixture({ user: { models: [{ id: 'custom' }] }, value: { models: [{ id: 'custom' }] } });
  models.button('reset').props.onClick();
  models.editor.render();
  await models.submit();
  assert.deepEqual(models.calls.mutations[0].ops, [{ op: 'unset', path: ['models'] }]);
});

test('routing shield defaults to off without materializing and saves atomically as boolean', async () => {
  const f = await fixture();
  assert.equal(f.control('shieldEnabled').props.checked, false);
  assert.ok(nodes(f.find(node => node.type === 'details')).includes(f.control('shieldEnabled')));
  await f.submit();
  assert.deepEqual(f.calls.mutations, []);

  const edited = await fixture();
  edited.change('shieldEnabled', true);
  edited.change('endpoint', 'https://gateway.example.test');
  await edited.submit();
  assert.deepEqual(edited.calls.mutations, [{
    ns: 'llm-gemini-native',
    revision: 17,
    ops: [
      { op: 'set', path: ['baseURL'], value: 'https://gateway.example.test' },
      { op: 'set', path: ['routingShield'], value: true },
    ],
  }]);
  assert.equal(edited.calls.accepted.length, 1);
  assert.deepEqual(edited.calls.closed, [true]);
  edited.editor.dispose();
  assert.equal(edited.subscribers.size, 0, 'unmount disposes the mirror subscription');
});

test('routing shield unchanged, reverted, cancelled, and legacy string drafts behave cleanly', async () => {
  for (const action of ['unchanged', 'reverted', 'cancelled']) {
    const f = await fixture({ routingShield: true });
    assert.equal(f.control('shieldEnabled').props.checked, true);
    if (action !== 'unchanged') f.change('shieldEnabled', false);
    if (action === 'reverted') f.change('shieldEnabled', true);
    if (action === 'cancelled') f.button('cancel').props.onClick();
    else await f.submit();
    assert.deepEqual(f.calls.mutations, [], action);
    assert.equal(f.calls.closed.length, 1, action);
    f.editor.dispose();
    assert.equal(f.subscribers.size, 0);
  }
  const legacy = await fixture({ routingShield: 'minimal' });
  assert.equal(legacy.control('shieldEnabled').props.checked, true);
  legacy.editor.dispose();
});

test('routing shield disables in read-only or busy states and preserves draft on conflict', async () => {
  const readonly = await fixture({ routingShield: true, writable: false });
  assert.equal(readonly.control('shieldEnabled').props.disabled, true);
  await readonly.submit();
  assert.deepEqual(readonly.calls.mutations, []);

  let release;
  const busy = await fixture({ routingShield: false, mutation: () => new Promise(resolve => { release = resolve; }) });
  busy.change('shieldEnabled', true);
  const pending = busy.submit();
  busy.editor.render();
  assert.equal(busy.control('shieldEnabled').props.disabled, true);
  release(undefined);
  await pending;

  const conflict = await fixture({ routingShield: false, mutation: () => ({ ok: false, error: { message: 'Revision conflict' } }) });
  conflict.change('shieldEnabled', true);
  await conflict.submit();
  conflict.editor.render();
  assert.equal(conflict.control('shieldEnabled').props.checked, true);
  assert.ok(text(conflict.editor.tree).includes('Revision conflict'));
  assert.deepEqual(conflict.calls.closed, []);
});

test('English and Chinese render localized retry and shield settings', async () => {
  const keys = ['quotaRetry', 'quotaRetryEnabled', 'retryCount', 'retryInitial', 'retryMax', 'retryHelp', 'invalidRetryCount', 'invalidRetryDelay', 'invalidRetryOrder', 'shieldTitle', 'shieldEnabled', 'shieldHelp'];
  for (const locale of ['en', 'zh']) {
    const f = await fixture({ locale });
    const toggle = f.control('shieldEnabled');
    assert.equal(toggle.props.role, 'switch');
    if (locale === 'zh') assert.equal(toggle.props['aria-label'], '开启防降智');
    for (const key of keys) assert.equal(typeof f.dictionaries[locale][key], 'string', `${locale}:${key}`);
    const content = text(f.editor.tree);
    assert.ok(content.includes(f.t('retryHelp')));
    assert.ok(content.includes(f.t('shieldHelp')));
  }
});

test('ModelPicker deselect all only clears filtered visible models', async () => {
  const candidates = [
    { id: 'gemini-alpha', name: 'Gemini Alpha' },
    { id: 'gemini-beta', name: 'Gemini Beta' },
  ];
  const f = await fixture({ interrogation: async () => ({ ok: true, value: candidates }) });
  await f.button('fetch').props.onClick();
  f.editor.render();
  const pickerElement = nodes(f.editor.tree).find(node => typeof node.type === 'function' && node.type.name === 'ModelPicker');
  assert.ok(pickerElement, 'ModelPicker should mount after fetching candidates');

  const added = [];
  const dialog = { showModal() {}, close() {} };
  const r = new (f.editor.constructor)(props => {
    const tree = pickerElement.type(props);
    if (tree?.props?.ref) tree.props.ref.current = dialog;
    return tree;
  }, { ...pickerElement.props, onAdd: models => added.push(...models) });
  r.render();
  const search = nodes(r.tree).find(node => node.props?.type === 'search');
  search.props.onChange({ target: { value: 'alpha' } });
  r.render(false);
  const toggle = nodes(r.tree).find(node => node.type === 'button' && text(node) === f.t('deselectAll'));
  assert.ok(toggle, 'filtered view should offer Deselect all');
  toggle.props.onClick();
  r.render(false);
  const adopt = nodes(r.tree).find(node => node.type === 'button' && text(node) === f.t('adopt'));
  adopt.props.onClick();
  r.dispose();
  assert.deepEqual(added.map(model => model.id), ['gemini-beta']);
  f.editor.dispose();
});
