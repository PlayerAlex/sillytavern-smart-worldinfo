// The same production interceptor, event and test action run against a small ST host.
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import * as engine from '../recall.js';
import * as initialization from '../initialization.js';

const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
export async function makeHost(options = {}, dom = null) {
    const host = { entries: [], chat: [], chatId: 'test', char: 'tester', user: '林夏', requests: 0, saves: 0, searches: 0 };
    const events = {};
    const event_types = { WORLDINFO_SCAN_DONE: 'scan', CHAT_CHANGED: 'chat', APP_READY: 'ready',
        CHAT_CREATED: 'created', GROUP_CHAT_CREATED: 'groupCreated', WORLDINFO_UPDATED: 'edited', CHARACTER_EDITED: 'cardEdited' };
    host.emit = name => events[name]?.();
    host.calls = [];
    host.storage = new Map();
    const extension_settings = { smartWorldInfo: { enabled: true, mode: 'hybrid', ...options } };
    const imports = {
        '/script.js': {
            event_types, eventSource: { on: (name, callback) => events[name] = callback },
            getMaxPromptTokens: () => host.promptLimit ?? (host.maxContext || 8192) - 840,
            getMaxResponseTokens: () => host.responseLimit || 1024,
            saveSettingsDebounced() { host.saves++; }, getCurrentChatId: () => host.chatId, this_chid: 0,
            substituteParams: key => key.replaceAll('{{char}}', host.char).replaceAll('{{user}}', host.user),
        },
        '/scripts/extensions.js': { extension_settings, getContext: () => ({
            chat: host.chat, name1: host.user, name2: host.char, groupId: host.groupId,
            characterId: 0, characters: [host.card], maxContext: host.maxContext,
            getWorldInfoNames: () => host.worlds ?? [...new Set(host.entries.map(e => e.world))],
            accountStorage: {
                getItem: key => host.storage.get(key) ?? null, setItem: (key, value) => host.storage.set(key, value),
                removeItem: key => host.storage.delete(key),
            },
            generateRaw: params => { host.calls.push(params); return host.answer(params); },
        }) },
        '/scripts/world-info.js': {
            getSortedEntries: async () => host.entries,
            parseRegexFromString: key => {
                const match = key.match(/^\/(.+)\/([gimsuy]*)$/);
                return match ? new RegExp(match[1], match[2]) : null;
            },
            world_info_case_sensitive: false, world_info_match_whole_words: false,
            world_info_logic: { AND_ANY: 0, NOT_ALL: 1, NOT_ANY: 2, AND_ALL: 3 },
        },
        '/scripts/constants.js': { GENERATION_TYPE_TRIGGERS: ['normal', 'continue', 'swipe', 'quiet', 'regenerate'] },
        '/scripts/tags.js': { getTagKeyForEntity: () => null },
        '/scripts/utils.js': { escapeHtml: x => x.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'), getCharaFilename: () => host.char,
            getStringHash: s => createHash('sha256').update(s).digest('hex') },
        '/scripts/popup.js': { Popup: class { constructor(root) { this.root = root; } show() { dom.body.append(this.root); } }, POPUP_TYPE: {} },
        './recall.js': { ...engine, recall(...args) { host.searches++; return engine.recall(...args); } },
        './initialization.js': initialization,
    };
    const context = vm.createContext({
        jQuery: callback => callback(), document: dom || { getElementById: () => null }, Map, Set, performance,
        fetch() { host.requests++; throw Error('Unexpected fetch'); },
    });
    const plugin = new vm.SourceTextModule(source + '\nexport { lastScan, testRecall, renderRows, buildPopupHtml };', { context });
    await plugin.link(name => {
        const api = imports[name];
        return new vm.SyntheticModule(Object.keys(api), function () {
            for (const [k, v] of Object.entries(api)) this.setExport(k, v);
        }, { context });
    });
    await plugin.evaluate();
    host.ui = plugin.namespace;
    host.settings = extension_settings;
    host.changeChat = id => { host.chatId = id; events.chat(); };
    host.scan = async (messages, { native = [], dry = false, timedEffects, trigger = 'normal', recurse = false, budget } = {}) => {
        host.chat = messages.map((m, i) => typeof m === 'string' ? { mes: m, is_user: (messages.length - i) % 2 === 1 } : m);
        if (!dry) context.smartWorldInfoInterceptor(host.chat, 8192, null, trigger);
        const entries = new Map(native.map(row => [`${row.world}.${row.uid}`, row]));
        const args = { activated: { entries }, sortedEntries: host.entries, timedEffects, state: { next: 0 }, budget };
        if (recurse) await events.scan({ ...args, state: { next: 1, loopCount: 1 } });
        await events.scan(args);
        if (host.requests) throw Error('Matching sent a network request');
        return entries;
    };
    return host;
}
