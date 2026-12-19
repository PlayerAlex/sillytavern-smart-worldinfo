// Simulate the host API boundary, keeping the production interceptor, event callback,
// ranking, prompt builders, settings migration and diagnostic action intact.
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import * as engine from '../recall.js';

const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
export async function makeHost(options = {}) {
    const host = { entries: [], chat: [], chatId: 'test', char: 'tester', prompts: new Map(), requests: 0, warnings: [] };
    const events = {};
    const event_types = { WORLDINFO_SCAN_DONE: 'scan', CHAT_CHANGED: 'chat', APP_READY: 'ready' };
    const extension_settings = { smartWorldInfo: { enabled: true, mode: 'hybrid', model: 'configured', ...options } };
    const imports = {
        '/script.js': {
            event_types, eventSource: { on: (name, callback) => events[name] = callback },
            getRequestHeaders: () => ({}), saveSettings() {}, saveSettingsDebounced() {},
            getCurrentChatId: () => host.chatId, characters: [], this_chid: 0,
            substituteParams: key => key.replaceAll('{{char}}', host.char),
            setExtensionPrompt: (key, text) => host.prompts.set(key, text),
            extension_prompt_types: { IN_PROMPT: 0 }, extension_prompt_roles: { SYSTEM: 0 },
        },
        '/scripts/extensions.js': { extension_settings, getContext: () => ({ chat: host.chat }) },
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
        '/scripts/utils.js': { escapeHtml: x => x, getCharaFilename: () => host.char },
        '/scripts/popup.js': { Popup: class {}, POPUP_TYPE: {} },
        './recall.js': engine,
    };
    const context = vm.createContext({
        jQuery: callback => callback(), document: { getElementById: () => null }, window: {},
        console: { warn: (...xs) => host.warnings.push(xs), info() {} }, Map, Set, performance,
        AbortController, setTimeout, clearTimeout, fetch() { host.requests++; throw Error('Unexpected fetch'); },
    });
    const plugin = new vm.SourceTextModule(source + '\nexport { lastDiagnostics, handleTestRecall, buildPopupHtml };', { context });
    await plugin.link(name => {
        const api = imports[name];
        return new vm.SyntheticModule(Object.keys(api), function () {
            for (const [k, v] of Object.entries(api)) this.setExport(k, v);
        }, { context });
    });
    await plugin.evaluate();
    host.ui = plugin.namespace;
    host.settings = extension_settings;
    host.scan = async (messages, { native = [], dry = false, timedEffects, trigger = 'normal', recurse = false } = {}) => {
        host.chat = messages.map((m, i) => typeof m === 'string' ? { mes: m, is_user: (messages.length - i) % 2 === 1 } : m);
        if (!dry) context.smartWorldInfoInterceptor(host.chat, 8192, null, trigger);
        const entries = new Map(native.map(row => [`${row.world}.${row.uid}`, row]));
        const args = { activated: { entries }, sortedEntries: host.entries, timedEffects, state: { next: 0 } };
        if (recurse) await events.scan({ ...args, state: { next: 1, loopCount: 1 } });
        await events.scan(args);
        if (host.warnings.length) throw host.warnings[0][1];
        if (host.requests) throw Error('Matching sent a network request');
        return entries;
    };
    return host;
}
