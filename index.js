// ============================================================================
// Smart World Info v3.3 — Local retrieval + Continuous Heat × 3-Tier Depth-of-Field (LOD)
//   - Replaces binary Blue/Green World Info with a unified architecture:
//       1) ACU Hard Isolation  -> Database entries stay 100% native ST
//       2) Pinned Full (📌)    -> Worldview / Rules / Core Locations stay full
//       3) Dynamic Heat (0~100)-> Smooth L2 Full <-> L1 Brief <-> L0 Card
//   - Pure frontend third-party extension (zero core file patches required)
//   - Deterministic per-chat heat snapshots (safe on reroll & message rewind)
//   - 1-hop relationship graph heat radiation + read-only DB state linkage
// ============================================================================

import {
    eventSource,
    event_types,
    getRequestHeaders,
    saveSettingsDebounced,
    saveSettings,
    substituteParams,
    getCurrentChatId,
    this_chid,
    characters,
    setExtensionPrompt,
    extension_prompt_types,
    extension_prompt_roles,
} from '/script.js';
import { extension_settings, getContext } from '/scripts/extensions.js';
import {
    getSortedEntries, parseRegexFromString, world_info_case_sensitive, world_info_match_whole_words,
    world_info_logic as WI_LOGIC,
} from '/scripts/world-info.js';
import { GENERATION_TYPE_TRIGGERS } from '/scripts/constants.js';
import { getTagKeyForEntity } from '/scripts/tags.js';
import { buildRecallIndex, matchesLiteral, recall } from './recall.js';
import { escapeHtml, getCharaFilename } from '/scripts/utils.js';
import { Popup, POPUP_TYPE } from '/scripts/popup.js';

const SETTINGS_KEY = 'smartWorldInfo';
const LEGACY_SETTINGS_KEY = 'asakuraSmartWI';
const CARDS_KEY = 'smartWorldInfoCards';
const PINS_KEY = 'smartWorldInfoPins';

const PROMPT_KEY_L1 = 'smart_wi_tier_brief';
const PROMPT_KEY_L0 = 'smart_wi_tier_roster';

const VIRTUAL_WORLD_NAME = '__swi_virtual__';
const VIRTUAL_L1_KEY = `${VIRTUAL_WORLD_NAME}.l1`;
const VIRTUAL_L0_KEY = `${VIRTUAL_WORLD_NAME}.l0`;

const WI_POS = {
    before: 0,
    after: 1,
    ANTop: 2,
    ANBottom: 3,
    atDepth: 4,
    EMTop: 5,
    EMBottom: 6,
    outlet: 7,
};

const WI_POS_LABELS = {
    0: '角色定义前',
    1: '角色定义后',
    2: '作者注释前',
    3: '作者注释后',
    4: '聊天深度 @D',
    5: '示例对话前',
    6: '示例对话后',
    7: 'Outlet',
};

const ROLE_LABELS = { 0: 'SYSTEM', 1: 'USER', 2: 'ASSISTANT' };

const DEFAULT_L0_HEADER =
    '以下是当前世界观中客观存在、本轮处于远景暂未展开详情的已知人物/势力/设定简目（仅作底景存在感参考；剧情自然需要时可提及或引入，提及后将自动升温展开详情，切勿生硬堆砌）：';

const DEFAULT_PINNED_CATEGORIES = '世界观, 规则, 地点, 系统';

const DEFAULT_PINNED_KEYWORDS =
    '世界观, 世界法则, 世界规则, 规则, 法则, 地点, 地图, 地理, 场景, 概览, 历法, 常识, 背景, 总纲, 系统, 文风, 写作, 指南, 规范, 禁忌, 指令, 协议, 动态指导, 脉络, 截断, 功能, 主角, <user>, {{user}}, username';

const DEFAULT_ACU_PREFIXES =
    'TavernDB-ACU, ACU-, 导演规划表, ReadableDataTable, WrapperStart, WrapperEnd';

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    mode: 'l1', // Legacy settings key for local recall.
    // Unified entry role policy (no blue/green model!)
    pinnedCategories: DEFAULT_PINNED_CATEGORIES,
    pinnedKeywords: DEFAULT_PINNED_KEYWORDS,
    inheritLegacyConstant: false, // false = pure category/keyword/manual pin; true = also auto-pin legacy constant entries until unpinned
    // Continuous Heat & 3-Tier LOD parameters
    maxL2: 6,
    maxL1: 5,
    maxL0: 35,
    l2Threshold: 70,
    l1Threshold: 30,
    heatDecay: 0.65,
    contextDepth: 4,
    l1BriefChars: 160,
    l0CardChars: 48,
    auxPosition: 'wi_after', // 'wi_after' | 'after_entry' | 'wi_before' | 'custom_wi' | 'depth' | 'after' | 'before'
    auxAnchorKey: '',
    auxAnchorTitle: '',
    auxCustomWiPos: WI_POS.after,
    auxDepth: 4,
    auxRole: 0, // 0=SYSTEM, 1=USER, 2=ASSISTANT
    auxOrder: 999,
    l0Header: DEFAULT_L0_HEADER,
    // Read-only DB linkage & ACU hard isolation
    useDatabaseContext: true,
    dbContextMaxChars: 900,
    acuProtect: true,
    acuProtectPrefixes: DEFAULT_ACU_PREFIXES,
    // Optional manual card compiler only
    useMainApi: true,
    apiUrl: '',
    apiKey: '',
    model: '',
    disableThinking: true,
    characterOverrides: {},
});

const MAX_HEAT_HISTORY_TURNS = 24;

/**
 * Deterministic per-chat heat snapshots:
 *   Map<chatId, Map<turnIndex, Map<entryKey, { heat: number, reason: string }>>>
 */
const chatHeatHistory = new Map();

// Only the current set of dynamic entries is indexed. No chat text is cached here.
let cachedRecall = null;
let pendingScan = null;

/** @type {object | null} */
let lastDiagnostics = null;

/** @type {string[]} */
let cachedFetchedModels = [];

/** @type {Popup | null} */
let activePopup = null;
/** @type {HTMLElement | null} */
let activePopupRoot = null;
let activeTab = 'strategy';
let cardsSearchQuery = '';
let cardsFilterMode = 'all'; // 'all' | 'pinned' | 'dynamic' | 'uncompiled'

/** Live module-level compilation progress state (survives tab switches & modal close/reopen) */
const compileState = {
    running: false,
    aborted: false,
    controller: null,
    total: 0,
    processed: 0,
    compiled: 0,
    skipped: 0,
    failed: 0,
    batchIndex: 0,
    batchTotal: 0,
    currentTitles: [],
    model: '',
    startedAt: 0,
    finishedAt: 0,
    lastError: '',
    logs: [],
    visible: false,
};

// ============================================================================
// Settings, Pins & Cross-Device Card Store
// ============================================================================

function getSettings() {
    if (!extension_settings[SETTINGS_KEY] && extension_settings[LEGACY_SETTINGS_KEY]) {
        extension_settings[SETTINGS_KEY] = { ...extension_settings[LEGACY_SETTINGS_KEY] };
    }
    if (!extension_settings[SETTINGS_KEY] || typeof extension_settings[SETTINGS_KEY] !== 'object') {
        extension_settings[SETTINGS_KEY] = {
            ...DEFAULT_SETTINGS,
            characterOverrides: {},
        };
    }
    const s = extension_settings[SETTINGS_KEY];

    // Smooth one-time migration of v2.0 fields into v3.0 Heat × LOD schema
    if (s.maxL2 === undefined && s.maxRecallEntries !== undefined) {
        s.maxL2 = Math.max(1, Math.min(30, Number(s.maxRecallEntries) || 6));
    }
    if (s.maxL1 === undefined && (s.maxBriefEntries !== undefined || s.tieredInjection !== undefined)) {
        s.maxL1 = s.tieredInjection === false ? 0 : Math.max(0, Math.min(20, Number(s.maxBriefEntries) || 5));
    }
    if (s.maxL0 === undefined && (s.greenIndexMaxItems !== undefined || s.injectGreenIndex !== undefined)) {
        s.maxL0 = s.injectGreenIndex === false ? 0 : Math.max(0, Math.min(200, Number(s.greenIndexMaxItems) || 35));
    }
    if (s.l1BriefChars === undefined && s.briefMaxChars !== undefined) {
        s.l1BriefChars = Math.max(80, Math.min(300, Number(s.briefMaxChars) || 160));
    }
    if (s.l0CardChars === undefined && s.greenIndexChars !== undefined) {
        s.l0CardChars = Math.max(12, Math.min(160, Number(s.greenIndexChars) || 48));
    }
    if (s.auxPosition === undefined && s.greenIndexPosition !== undefined) {
        s.auxPosition = s.greenIndexPosition;
    }
    if (s.auxDepth === undefined && s.greenIndexDepth !== undefined) {
        s.auxDepth = s.greenIndexDepth;
    }
    if (s.l0Header === undefined && s.greenIndexHeader !== undefined) {
        s.l0Header = s.greenIndexHeader;
    }
    // The old prompts and compiler settings may be user-edited. Leave them intact.
    s.mode = 'l1';
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (s[k] === undefined) s[k] = k === 'characterOverrides' ? {} : v;
    }
    if (!s.characterOverrides || typeof s.characterOverrides !== 'object') {
        s.characterOverrides = {};
    }
    return s;
}

function getCardsStore() {
    if (!extension_settings[CARDS_KEY] || typeof extension_settings[CARDS_KEY] !== 'object') {
        extension_settings[CARDS_KEY] = {};
    }
    return extension_settings[CARDS_KEY];
}

function getPinsStore() {
    if (!extension_settings[PINS_KEY] || typeof extension_settings[PINS_KEY] !== 'object') {
        extension_settings[PINS_KEY] = {};
    }
    return extension_settings[PINS_KEY];
}

function getCurrentCharKey() {
    try {
        const fn = getCharaFilename();
        if (fn) return String(fn);
    } catch { /* ignore */ }
    try {
        if (this_chid !== undefined && characters && characters[this_chid]) {
            return String(characters[this_chid].avatar || characters[this_chid].name || '');
        }
    } catch { /* ignore */ }
    return '';
}

function getCurrentCharName() {
    try {
        if (this_chid !== undefined && characters && characters[this_chid]) {
            return String(characters[this_chid].name || characters[this_chid].avatar || '当前角色');
        }
    } catch { /* ignore */ }
    return '未选择角色';
}

function resolveEffectiveMode() {
    const s = getSettings();
    const charKey = getCurrentCharKey();
    const rawOverride = (charKey && s.characterOverrides[charKey]) || 'inherit';
    const override = ['hybrid', 'ai_only'].includes(rawOverride) ? 'l1' : rawOverride;

    if (override === 'off') {
        return { active: false, mode: 'legacy', isOverride: true, override, charKey };
    }
    if (override === 'l1') {
        return { active: true, mode: override, isOverride: true, override, charKey };
    }
    if (!s.enabled) {
        return { active: false, mode: 'legacy', isOverride: false, override: 'inherit', charKey };
    }
    return { active: true, mode: 'l1', isOverride: false, override: 'inherit', charKey };
}

function parseTokenList(raw, fallback) {
    return String(raw ?? fallback ?? '')
        .split(/[,，\n]+/)
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean);
}

function stripHtmlComments(str) {
    return String(str || '').replace(/<!--[\s\S]*?-->/g, '').trim();
}

function isAcuPrefixEntry(entry, s = getSettings()) {
    if (!entry) return false;
    if (!s.acuProtect) return false;
    const clean = stripHtmlComments(entry.comment).toLowerCase();
    if (!clean) return false;
    return parseTokenList(s.acuProtectPrefixes, DEFAULT_ACU_PREFIXES).some((p) => clean.includes(p));
}

function getEntryKey(entry) {
    return `${entry.world}.${entry.uid}`;
}

function parseAcuSkillMeta(comment) {
    const raw = String(comment || '');
    const m = raw.match(/<!--\s*ACU_SKILL_META_START\s*([\s\S]*?)\s*ACU_SKILL_META_END\s*-->/i);
    if (!m) return null;
    try {
        const obj = JSON.parse(m[1].trim());
        if (obj && typeof obj === 'object') {
            return { description: String(obj.description || '').trim() };
        }
    } catch { /* ignore */ }
    return null;
}

function getEntryTitle(entry) {
    const clean = stripHtmlComments(entry?.comment).split(/\r?\n/)[0].trim();
    if (clean) return clean;
    if (Array.isArray(entry?.key) && entry.key.length) {
        return String(entry.key[0] || '').trim() || `#${entry.uid}`;
    }
    return `#${entry?.uid ?? '?'}`;
}

function extractCleanTitle(title) {
    const cleaned = stripHtmlComments(title)
        .split(/\r?\n/)[0]
        .replace(/^[\[\(【《「『（\s]+|[\]\)】》」』）\s]+$/g, '')
        .trim();
    return (cleaned.length >= 2 && cleaned.length <= 24) ? cleaned : '';
}

function compactSummary(content, maxChars) {
    const clean = String(content || '')
        .replace(/^@@[^\n]*\n?/gm, '')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<[^>]{1,80}>/g, ' ')
        .replace(/[#*`>_~|]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const limit = Math.max(12, Math.min(400, Number(maxChars) || 140));
    return clean.length > limit ? clean.slice(0, limit) + '…' : clean;
}

function simpleHash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
}

function getEntryContentHash(entry) {
    return simpleHash(`${getEntryTitle(entry)}|${(entry?.key || []).join(',')}|${String(entry?.content || '')}`);
}

function resolveEntryCardMeta(entry, s) {
    const entryKey = getEntryKey(entry);
    const cards = getCardsStore();
    const cached = cards[entryKey];

    if (cached && cached.card && (cached.source === 'manual' || cached.hash === getEntryContentHash(entry))) {
        return {
            category: cached.category || '',
            card: cached.card,
            brief: cached.brief || cached.card,
            source: cached.source || 'ai',
        };
    }

    const acuMeta = parseAcuSkillMeta(entry.comment);
    if (acuMeta && acuMeta.description) {
        const briefChars = Math.max(80, Math.min(300, Number(s?.l1BriefChars) || 160));
        return {
            category: '',
            card: acuMeta.description,
            brief: String(entry.content || '').length > briefChars
                ? `${acuMeta.description}；${compactSummary(entry.content, briefChars)}`
                : compactSummary(entry.content, briefChars),
            source: 'acu_meta',
        };
    }

    return {
        category: '',
        card: compactSummary(entry.content, s?.l0CardChars || 48),
        brief: compactSummary(entry.content, s?.l1BriefChars || 160),
        source: 'raw',
    };
}

// ============================================================================
// Unified Entry Role Classifier (No Blue/Green! Only ACU / Pinned Full / Dynamic Heat)
// ============================================================================

function isStructuralWrapperEntry(entry) {
    const title = getEntryTitle(entry);
    const body = String(entry?.content || '').trim();
    if (!body) return false;
    // Tiny XML/section wrapper tags (e.g. "<xxx>" / "</xxx>" or titles ending with 头/尾)
    if (body.length <= 90 && /^<\/?[a-zA-Z0-9_\-\u4e00-\u9fa5\s="'/:.]+>$/.test(body)) {
        return true;
    }
    if (body.length <= 120 && /(?:头|尾|start|end|header|footer|wrapper)$/i.test(title)) {
        return true;
    }
    return false;
}

/**
 * Resolve an entry's role in the Heat × LOD system:
 *   - 'disabled' : entry is disabled in ST
 *   - 'acu'      : protected database entry (100% hard-isolated native ST)
 *   - 'pinned'   : 常驻全段 (always full text — worldview, rules, core locations, wrappers, manual 📌)
 *   - 'dynamic'  : 动态景深 (flows continuously 0..100° across L2 / L1 / L0)
 */
function isVirtualAuxEntry(entry) {
    return Boolean(entry && entry.world === VIRTUAL_WORLD_NAME);
}

function resolveEntryRole(entry, s = getSettings()) {
    if (!entry || entry.disable == true || isVirtualAuxEntry(entry)) return { role: 'disabled', reason: 'disabled', manual: null };
    if (isAcuPrefixEntry(entry, s)) return { role: 'acu', reason: 'acu_prefix', manual: null };

    const key = getEntryKey(entry);
    const pins = getPinsStore();
    const manualPin = pins[key];

    // 1. Explicit per-entry manual 📌 toggle always wins
    if (manualPin === true) return { role: 'pinned', reason: 'manual_pin', manual: true };
    if (manualPin === false) return { role: 'dynamic', reason: 'manual_unpin', manual: false };

    // 2. Structural XML/section wrappers stay full so tags never break
    if (isStructuralWrapperEntry(entry)) return { role: 'pinned', reason: 'wrapper', manual: null };

    // 3. Explicit ST @@activate decorator stays pinned
    if (Array.isArray(entry.decorators) && entry.decorators.includes('@@activate')) {
        return { role: 'pinned', reason: 'decorator', manual: null };
    }

    // 4. Compiled/manual category matches pinnedCategories (default: 世界观, 规则, 地点, 系统)
    if (getCardsStore()[key]?.category) {
        const category = resolveEntryCardMeta(entry, s).category;
        const pinnedCats = parseTokenList(s.pinnedCategories, DEFAULT_PINNED_CATEGORIES);
        if (category && pinnedCats.some(c => category.toLowerCase().includes(c))) {
            return { role: 'pinned', reason: `cat:${category}`, manual: null };
        }
    }

    // 5. Title matches pinnedKeywords (worldview / rules / core locations / system / style)
    const titleLower = getEntryTitle(entry).toLowerCase();
    const pinnedKws = parseTokenList(s.pinnedKeywords, DEFAULT_PINNED_KEYWORDS);
    if (titleLower && pinnedKws.some((kw) => titleLower.includes(kw))) {
        return { role: 'pinned', reason: 'title_rule', manual: null };
    }

    // 6. Optional legacy fallback (off by default to truly abolish blue/green dichotomy)
    if (s.inheritLegacyConstant === true && entry.constant == true) {
        return { role: 'pinned', reason: 'legacy_const', manual: null };
    }

    return { role: 'dynamic', reason: 'heat_pool', manual: null };
}

function passesRuntimeFilters(entry, globalScanData, timedEffects) {
    if (!entry || entry.disable == true) return false;
    if (entry.delayUntilRecursion) return false;

    if (Array.isArray(entry.decorators) && entry.decorators.includes('@@dont_activate')) {
        return false;
    }

    if (Array.isArray(entry.triggers) && entry.triggers.length > 0 && globalScanData?.trigger) {
        if (!entry.triggers.includes(globalScanData.trigger)) return false;
    }

    if (entry.characterFilter?.names?.length > 0) {
        const charFn = getCurrentCharKey();
        if (charFn) {
            const nameIncluded = entry.characterFilter.names.includes(charFn);
            const filtered = entry.characterFilter.isExclude ? nameIncluded : !nameIncluded;
            if (filtered) return false;
        }
    }

    if (entry.characterFilter?.tags?.length) {
        const tagKey = getTagKeyForEntity(this_chid);
        const tags = tagKey && getContext().tagMap?.[tagKey];
        if (Array.isArray(tags)) {
            const included = entry.characterFilter.tags.some(tag => tags.includes(tag));
            if (entry.characterFilter.isExclude ? included : !included) return false;
        }
    }
    if (timedEffects?.isEffectActive('delay', entry)) return false;
    if (timedEffects?.isEffectActive('cooldown', entry) && !timedEffects.isEffectActive('sticky', entry)) return false;
    return true;
}

// ============================================================================
// Pure Frontend LLM Transport (ST Built-in Proxy = 0 CORS, or Custom Direct)
// ============================================================================

function normalizeOpenAIBaseUrl(rawUrl) {
    let url = String(rawUrl || '').trim();
    if (!url) return '';
    url = url.replace(/\/+$/, '');
    url = url.replace(/\/chat\/completions$/i, '');
    url = url.replace(/\/models$/i, '');
    return url;
}

function extractRawContentFromChoice(choice) {
    const rawContent = choice?.message?.content ?? choice?.text ?? '';
    return (Array.isArray(rawContent)
        ? rawContent.map((p) => (typeof p === 'string' ? p : (p?.text || ''))).join('\n')
        : String(rawContent)).trim();
}

function stripReasoningAndFences(rawText) {
    let cleaned = String(rawText || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/<thought>[\s\S]*?<\/thought>/gi, '')
        .trim();
    const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch) cleaned = fenceMatch[1].trim();
    return cleaned;
}

async function fetchAvailableModels(s) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12_000);
    try {
        if (s.useMainApi) {
            const oai = getContext()?.chatCompletionSettings || {};
            const source = oai.chat_completion_source || 'custom';
            const resp = await fetch('/api/backends/chat-completions/status', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    chat_completion_source: source,
                    custom_url: oai.custom_url || '',
                    reverse_proxy: oai.reverse_proxy || '',
                    proxy_password: oai.proxy_password || '',
                    custom_include_headers: oai.custom_include_headers || '',
                }),
                signal: ctrl.signal,
            });
            if (!resp.ok) return { ok: false, error: `拉取模型失败：HTTP ${resp.status}`, models: [] };
            const json = await resp.json();
            const list = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.models) ? json.models : []);
            const models = list
                .map((m) => (typeof m === 'string' ? m : (m?.id || m?.name || '')))
                .filter(Boolean)
                .sort((a, b) => a.localeCompare(b));
            return { ok: true, models, sourceLabel: oai.custom_url || source };
        }

        const baseUrl = normalizeOpenAIBaseUrl(s.apiUrl);
        if (!baseUrl) return { ok: false, error: '请先填写自定义 API 地址。', models: [] };
        const headers = { Accept: 'application/json' };
        if (s.apiKey) headers['Authorization'] = `Bearer ${String(s.apiKey).trim()}`;
        const resp = await fetch(`${baseUrl}/models`, { method: 'GET', headers, signal: ctrl.signal });
        if (!resp.ok) return { ok: false, error: `拉取模型失败：HTTP ${resp.status}`, models: [] };
        const json = await resp.json();
        const list = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.models) ? json.models : []);
        const models = list
            .map((m) => (typeof m === 'string' ? m : (m?.id || m?.name || '')))
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b));
        return { ok: true, models, sourceLabel: baseUrl };
    } catch (err) {
        return {
            ok: false,
            error: err?.name === 'AbortError' ? '拉取模型超时 (12s)' : String(err?.message || err),
            models: [],
        };
    } finally {
        clearTimeout(timer);
    }
}

async function callSmallLLM(s, { messages, temperature = 0.1, maxTokens = 512, timeoutMs = 6500, signal = null }) {
    const cleanModel = String(s.model || '').trim();
    if (!cleanModel) return { ok: false, reason: '未配置小模型名称', rawReply: '' };

    const safeTemp = Math.max(0, Math.min(1.5, Number.isFinite(Number(temperature)) ? Number(temperature) : 0.1));
    const safeMaxTokens = Math.max(64, Math.min(8192, Number(maxTokens) || 512));
    const safeTimeout = Math.max(1500, Math.min(60_000, Number(timeoutMs) || 6500));
    const disableThinking = s.disableThinking !== false;
    const ml = cleanModel.toLowerCase();
    const wantsThinkingObj = disableThinking && (ml.includes('doubao') || ml.includes('deepseek') || ml.includes('seed') || ml.includes('glm') || ml.includes('qwen'));
    const wantsReasoningMinimal = disableThinking && (ml.includes('gemini') || ml.includes('gpt-5') || /(?:^|\/)o[134](?:-|$)/.test(ml));

    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
    }, safeTimeout);
    const onExternalAbort = () => ctrl.abort();
    if (signal) {
        if (signal.aborted) {
            clearTimeout(timer);
            return { ok: false, aborted: true, reason: '已手动停止', rawReply: '' };
        }
        signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
        if (s.useMainApi) {
            const oai = getContext()?.chatCompletionSettings || {};
            const baseBody = {
                messages,
                model: cleanModel,
                temperature: safeTemp,
                max_tokens: safeMaxTokens,
                stream: false,
                chat_completion_source: oai.chat_completion_source || 'custom',
                custom_url: oai.custom_url || '',
                reverse_proxy: oai.reverse_proxy || '',
                proxy_password: oai.proxy_password || '',
                custom_include_headers: oai.custom_include_headers || '',
            };
            const reqBody = { ...baseBody };
            let usedHint = false;
            if (wantsThinkingObj) {
                reqBody.custom_include_body = 'thinking:\n  type: disabled';
                usedHint = true;
            } else if (wantsReasoningMinimal) {
                // Note: ST's custom source ignores top-level reasoning_effort and only merges custom_include_body!
                reqBody.reasoning_effort = 'minimal';
                reqBody.custom_include_body = 'reasoning_effort: minimal';
                usedHint = true;
            }

            let resp = await fetch('/api/backends/chat-completions/generate', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify(reqBody),
                signal: ctrl.signal,
            });
            if (resp.status === 400 && usedHint) {
                resp = await fetch('/api/backends/chat-completions/generate', {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify(baseBody),
                    signal: ctrl.signal,
                });
            }
            if (!resp.ok) {
                const snippet = (await resp.text().catch(() => '')).slice(0, 180);
                return { ok: false, reason: `主连接代理 HTTP ${resp.status}${snippet ? ': ' + snippet : ''}`, rawReply: '' };
            }
            const data = await resp.json();
            if (data?.error) {
                const msg = typeof data.error === 'string' ? data.error : (data.error?.message || JSON.stringify(data.error).slice(0, 160));
                return { ok: false, reason: `上游错误: ${msg}`, rawReply: '' };
            }
            const choice = data?.choices?.[0];
            const rawReply = extractRawContentFromChoice(choice);
            const hasReasoningOnly = !rawReply && Boolean(choice?.message?.reasoning_content || choice?.message?.reasoning);
            const finishReason = choice?.finish_reason || '';
            return { ok: true, rawReply, hasReasoningOnly, finishReason };
        }

        const baseUrl = normalizeOpenAIBaseUrl(s.apiUrl);
        if (!baseUrl) return { ok: false, reason: '未填写自定义 API 地址', rawReply: '' };
        const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
        if (s.apiKey) headers['Authorization'] = `Bearer ${String(s.apiKey).trim()}`;

        const baseBody = {
            model: cleanModel,
            messages,
            temperature: safeTemp,
            max_tokens: safeMaxTokens,
            stream: false,
        };
        const reqBody = { ...baseBody };
        let usedHint = false;
        if (wantsThinkingObj) {
            reqBody.thinking = { type: 'disabled' };
            usedHint = true;
        } else if (wantsReasoningMinimal) {
            reqBody.reasoning_effort = 'minimal';
            usedHint = true;
        }

        let resp = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify(reqBody),
            signal: ctrl.signal,
        });
        if (resp.status === 400 && usedHint) {
            resp = await fetch(`${baseUrl}/chat/completions`, {
                method: 'POST',
                headers,
                body: JSON.stringify(baseBody),
                signal: ctrl.signal,
            });
        }
        if (!resp.ok) {
            const snippet = (await resp.text().catch(() => '')).slice(0, 180);
            return { ok: false, reason: `上游 HTTP ${resp.status}${snippet ? ': ' + snippet : ''}`, rawReply: '' };
        }
        const data = await resp.json();
        const choice = data?.choices?.[0];
        const rawReply = extractRawContentFromChoice(choice);
        const hasReasoningOnly = !rawReply && Boolean(choice?.message?.reasoning_content || choice?.message?.reasoning);
        const finishReason = choice?.finish_reason || '';
        return { ok: true, rawReply, hasReasoningOnly, finishReason };
    } catch (err) {
        if (signal?.aborted) {
            return { ok: false, aborted: true, reason: '已手动停止', rawReply: '' };
        }
        return {
            ok: false,
            reason: (err?.name === 'AbortError' || timedOut)
                ? `请求超时 (${Math.round(safeTimeout / 1000)}s)`
                : String(err?.message || err),
            rawReply: '',
        };
    } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onExternalAbort);
    }
}

// ============================================================================
// Read-Only Database State Extractor (100% Non-Intrusive)
// ============================================================================

const DB_STATE_KEYWORDS = [
    'readabledatatable',
    '纪要索引',
    '重要角色表-索引',
    '备忘录索引',
    '导演规划',
    '全局状态',
    '场景状态',
];

function extractReadOnlyDatabaseContext(sortedEntries, maxChars = 900) {
    const limit = Math.max(200, Math.min(2000, Number(maxChars) || 900));
    const snippets = [];
    let used = 0;

    for (const entry of sortedEntries) {
        if (!entry || entry.disable || !entry.constant) continue;
        const title = getEntryTitle(entry);
        const tl = title.toLowerCase();
        if (!DB_STATE_KEYWORDS.some((kw) => tl.includes(kw))) continue;

        const cleanBody = String(entry.content || '')
            .replace(/<!--[\s\S]*?-->/g, '')
            .replace(/<[^>]{1,60}>/g, ' ')
            .replace(/[ \t]+/g, ' ')
            .replace(/\n{2,}/g, '\n')
            .trim();
        if (!cleanBody) continue;

        const remaining = limit - used;
        if (remaining <= 60) break;

        const piece = cleanBody.length > remaining ? cleanBody.slice(0, remaining) + '…' : cleanBody;
        snippets.push(`[${title.replace(/^TavernDB-ACU-(CustomExport-)?/i, '')}]\n${piece}`);
        used += piece.length + 12;
    }

    return snippets.join('\n');
}

// ============================================================================
// Continuous Heat Engine (0..100° with Deterministic Snapshots & Smooth Decay)
// ============================================================================

function collectRecentMessages(chatMessages, depth) {
    const safeDepth = Math.max(1, Math.min(12, Number(depth) || 4));
    const ctx = getContext();
    const sourceArr = Array.isArray(chatMessages)
        ? chatMessages
        : (Array.isArray(ctx?.chat) ? ctx.chat : []);

    const liveMsgs = [];
    let nonSystemCount = 0;
    for (let i = sourceArr.length - 1; i >= 0; i--) {
        const m = sourceArr[i];
        if (!m || m.is_system) continue;
        nonSystemCount++;
        if (liveMsgs.length < safeDepth) {
            const text = String(m.mes || '').trim();
            if (text) liveMsgs.push({ role: m.is_user ? 'user' : 'assistant', text });
        }
    }

    return {
        newestFirst: liveMsgs,
        turnIndex: nonSystemCount,
    };
}

function expandKey(raw) {
    const key = String(raw || '').trim();
    return key.includes('{{') || key.includes('<') ? String(substituteParams(key) || '').trim() : key;
}

function getRecallIndex(entries) {
    const cards = getCardsStore();
    const documents = entries.map(entry => {
        const key = getEntryKey(entry);
        const manual = cards[key]?.source === 'manual' ? cards[key] : null;
        const title = extractCleanTitle(stripHtmlComments(entry.comment)
            .replace(/^(?:【[^】]{1,8}】|\[[^\]]{1,8}\]|(?:人物|角色|物品|势力|事件)\s*[:：])\s*(?=\S)/, ''));
        return {
            key, title,
            keys: (entry.key || []).map(expandKey).filter(Boolean),
            description: manual ? `${manual.card || ''}\n${manual.brief || ''}` : parseAcuSkillMeta(entry.comment)?.description,
            content: String(entry.content || ''),
            sensitive: entry.caseSensitive ?? world_info_case_sensitive,
            whole: entry.matchWholeWords ?? (world_info_match_whole_words || undefined),
        };
    });
    // Compare the source fields, not just content length. ST returns fresh clones on each scan.
    const unchanged = cachedRecall?.documents.length === documents.length && documents.every((doc, i) => {
        const prev = cachedRecall.documents[i];
        return doc.key === prev.key && doc.title === prev.title && doc.content === prev.content
            && doc.description === prev.description && doc.sensitive === prev.sensitive && doc.whole === prev.whole
            && doc.keys.length === prev.keys.length && doc.keys.every((key, j) => key === prev.keys[j]);
    });
    if (!unchanged) cachedRecall = { documents, index: buildRecallIndex(documents, parseRegexFromString) };
    return cachedRecall.index;
}

function checkSecondaryKeys(combinedText, entry) {
    const hasSecondary = Boolean(entry.selective && Array.isArray(entry.keysecondary) && entry.keysecondary.length);
    if (!hasSecondary) return true;
    const keys = entry.keysecondary.map(expandKey).filter(Boolean);
    if (!keys.length) return true;
    const match = key => {
        const regex = parseRegexFromString(key);
        if (regex) return regex.test(combinedText);
        return matchesLiteral(combinedText, key, entry.caseSensitive ?? world_info_case_sensitive,
            entry.matchWholeWords ?? world_info_match_whole_words);
    };
    switch (entry.selectiveLogic ?? WI_LOGIC.AND_ANY) {
        case WI_LOGIC.NOT_ANY: return !keys.some(match);
        case WI_LOGIC.NOT_ALL: return !keys.every(match);
        case WI_LOGIC.AND_ALL: return keys.every(match);
        default: return keys.some(match);
    }
}

function getChatHistoryMap(chatId) {
    const key = String(chatId || '__default__');
    if (!chatHeatHistory.has(key)) chatHeatHistory.set(key, new Map());
    return chatHeatHistory.get(key);
}

/**
 * Find the deterministic pre-turn heat baseline (largest saved turn < turnIndex).
 * Rerolls at the same turnIndex automatically reuse the exact same baseline (zero double-decay!).
 */
function getDecayedPriorHeatMap(chatId, turnIndex, decay) {
    const history = getChatHistoryMap(chatId);
    let prevTurn = -1;
    for (const t of history.keys()) {
        if (t < turnIndex && t > prevTurn) prevTurn = t;
    }
    const out = new Map();
    if (prevTurn < 0) return { map: out, hadSnapshot: false };

    const prevSnap = history.get(prevTurn);
    // Typical user+AI round increments turnIndex by 2; cap exponent at 4 to keep cooling smooth
    const roundsElapsed = Math.min(4, Math.max(1, Math.round((turnIndex - prevTurn) / 2)));
    const factor = Math.pow(decay, roundsElapsed);

    for (const [entryKey, rec] of prevSnap.entries()) {
        const cooled = Math.round((rec.heat || 0) * factor);
        if (cooled >= 4) {
            out.set(entryKey, { heat: cooled, prevHeat: rec.heat || 0, prevReason: rec.reason || '' });
        }
    }
    return { map: out, hadSnapshot: true };
}

function commitHeatSnapshot(chatId, turnIndex, heatStates) {
    const history = getChatHistoryMap(chatId);
    // Prune any future turns beyond turnIndex (handles rewind / deleted messages cleanly)
    for (const t of [...history.keys()]) {
        if (t > turnIndex) history.delete(t);
    }
    const snap = new Map();
    for (const st of heatStates) {
        if (st.heat >= 5) {
            snap.set(st.entryKey, { heat: st.heat, reason: st.reason });
        }
    }
    history.set(turnIndex, snap);

    while (history.size > MAX_HEAT_HISTORY_TURNS) {
        const oldestKey = Math.min(...history.keys());
        history.delete(oldestKey);
    }
}

// ============================================================================
// Tier L1 (Brief) & Tier L0 (Distant Horizon Card) Builders — Zero Overlap
// ============================================================================

function buildL1BriefBlock(plan, allFullKeys) {
    if (!plan?.active || !plan.l1Items || plan.l1Items.length === 0) return null;
    const s = getSettings();
    const lines = [];
    const includedKeys = new Set();

    for (const st of plan.l1Items) {
        if (allFullKeys instanceof Map && allFullKeys.has(st.entryKey)) continue;
        if (allFullKeys instanceof Set && allFullKeys.has(st.entryKey)) continue;

        const title = getEntryTitle(st.entry).slice(0, 32);
        const cardMeta = resolveEntryCardMeta(st.entry, s);
        const catTag = cardMeta.category ? `[${cardMeta.category}] ` : '';
        lines.push(`- ${catTag}${title}：${cardMeta.brief}`);
        includedKeys.add(st.entryKey);
    }

    if (lines.length === 0) return null;
    const text = `<world_lore_brief>\n以下为与当前场景存在余温或次要关联的设定精华摘要（如需详写其细节，自然提及即可升温展开完整正文）：\n${lines.join('\n')}\n</world_lore_brief>`;
    return { text, count: lines.length, chars: text.length, includedKeys };
}

function buildL0HorizonBlock(plan, allFullKeys, l1IncludedKeys) {
    if (!plan?.active || !plan.l0Items || plan.l0Items.length === 0) return null;
    const s = getSettings();
    const maxL0 = Math.max(0, Math.min(200, Number(s.maxL0 ?? 35)));
    if (maxL0 === 0) return null;

    const excluded = new Set();
    if (allFullKeys instanceof Map) for (const k of allFullKeys.keys()) excluded.add(k);
    else if (allFullKeys instanceof Set) for (const k of allFullKeys) excluded.add(k);
    if (l1IncludedKeys instanceof Set) for (const k of l1IncludedKeys) excluded.add(k);

    const remaining = plan.l0Items.filter((st) => !excluded.has(st.entryKey));
    const selected = remaining.slice(0, maxL0);
    if (selected.length === 0) return null;

    const lines = [];
    const includedKeys = new Set();
    for (const st of selected) {
        const entry = st.entry;
        const title = getEntryTitle(entry).slice(0, 32);
        const cardMeta = resolveEntryCardMeta(entry, s);
        const catTag = cardMeta.category ? `[${cardMeta.category}] ` : '';
        const extraKeys = (Array.isArray(entry.key) ? entry.key : [])
            .map((k) => String(k || '').trim())
            .filter((k) => k && !k.startsWith('/') && k.toLowerCase() !== title.toLowerCase())
            .slice(0, 2);
        const aliasPart = extraKeys.length ? `（${extraKeys.join('/')}）` : '';
        const cardText = cardMeta.card;
        if (!title && !cardText) continue;
        lines.push(`- ${catTag}${title}${aliasPart}${cardText ? '：' + cardText : ''}`);
        includedKeys.add(st.entryKey);
    }

    if (lines.length === 0) return null;
    const header = String(s.l0Header || '').trim() || DEFAULT_L0_HEADER;
    const text = `<world_lore_index>\n${header}\n${lines.join('\n')}\n</world_lore_index>`;
    return { text, count: lines.length, totalPoolRemaining: remaining.length, chars: text.length, includedKeys };
}

function resolveAuxPlacement(s, sortedEntries = []) {
    const posMode = s.auxPosition || 'wi_after';
    const safeOrder = Number.isFinite(Number(s.auxOrder)) ? Math.max(0, Math.min(9999, Number(s.auxOrder))) : 999;
    const safeDepth = Math.max(0, Math.min(20, Number(s.auxDepth ?? 4)));
    const safeRole = [0, 1, 2].includes(Number(s.auxRole)) ? Number(s.auxRole) : 0;

    if (posMode === 'after_entry') {
        const cleanEntries = (sortedEntries || []).filter((e) => e && !isVirtualAuxEntry(e));
        let anchor = null;
        if (s.auxAnchorKey) {
            anchor = cleanEntries.find((e) => getEntryKey(e) === s.auxAnchorKey) || null;
        }
        const titleQuery = String(s.auxAnchorTitle || '').trim().toLowerCase();
        if (!anchor && titleQuery) {
            anchor = cleanEntries.find((e) => getEntryTitle(e).toLowerCase() === titleQuery)
                || cleanEntries.find((e) => getEntryTitle(e).toLowerCase().includes(titleQuery))
                || null;
        }
        if (anchor) {
            const wiPos = Number.isInteger(Number(anchor.position)) ? Number(anchor.position) : WI_POS.after;
            const depth = Number.isFinite(Number(anchor.depth)) ? Number(anchor.depth) : 4;
            const role = [0, 1, 2].includes(Number(anchor.role)) ? Number(anchor.role) : 0;
            const anchorOrder = Number.isFinite(Number(anchor.order)) ? Number(anchor.order) : 100;
            const order = Number((anchorOrder + 0.01).toFixed(4));
            const posText = WI_POS_LABELS[wiPos] || `位置${wiPos}`;
            const extra = wiPos === WI_POS.atDepth ? ` @D${depth}/${ROLE_LABELS[role]}` : '';
            return {
                mode: 'wi',
                position: wiPos,
                depth,
                role,
                order,
                outletName: anchor.outletName || '',
                anchorFound: true,
                label: `紧跟「${getEntryTitle(anchor)}」后（${posText}${extra} · 顺序 ${order}）`,
            };
        }
        return {
            mode: 'wi',
            position: WI_POS.after,
            depth: 4,
            role: 0,
            order: safeOrder,
            outletName: '',
            anchorFound: false,
            label: titleQuery
                ? `未找到锚点「${s.auxAnchorTitle}」，已自动回退到角色定义后（顺序 ${safeOrder}）`
                : `未选择锚点条目，暂注入至角色定义后（顺序 ${safeOrder}）`,
        };
    }

    if (posMode === 'wi_after') {
        return {
            mode: 'wi',
            position: WI_POS.after,
            depth: 4,
            role: 0,
            order: safeOrder,
            outletName: '',
            label: `角色定义后（顺序 ${safeOrder}）`,
        };
    }

    if (posMode === 'wi_before') {
        return {
            mode: 'wi',
            position: WI_POS.before,
            depth: 4,
            role: 0,
            order: safeOrder,
            outletName: '',
            label: `角色定义前（顺序 ${safeOrder}）`,
        };
    }

    if (posMode === 'custom_wi') {
        const wiPos = Number.isInteger(Number(s.auxCustomWiPos)) ? Number(s.auxCustomWiPos) : WI_POS.after;
        const posText = WI_POS_LABELS[wiPos] || `位置${wiPos}`;
        const extra = wiPos === WI_POS.atDepth ? ` @D${safeDepth}/${ROLE_LABELS[safeRole]}` : '';
        return {
            mode: 'wi',
            position: wiPos,
            depth: safeDepth,
            role: safeRole,
            order: safeOrder,
            outletName: '',
            label: `自定义世界书（${posText}${extra} · 顺序 ${safeOrder}）`,
        };
    }

    if (posMode === 'before') {
        return {
            mode: 'ext',
            extPos: extension_prompt_types.BEFORE_PROMPT,
            depth: 0,
            role: extension_prompt_roles.SYSTEM,
            label: '提示词前（扩展注入）',
        };
    }

    if (posMode === 'depth') {
        return {
            mode: 'ext',
            extPos: extension_prompt_types.IN_CHAT,
            depth: safeDepth,
            role: safeRole,
            label: `聊天深度 @D${safeDepth}/${ROLE_LABELS[safeRole]}（扩展注入）`,
        };
    }

    return {
        mode: 'ext',
        extPos: extension_prompt_types.IN_PROMPT,
        depth: 0,
        role: extension_prompt_roles.SYSTEM,
        label: '提示词后（扩展注入）',
    };
}

function createVirtualWiEntry(uid, comment, content, placement, orderOffset = 0) {
    return {
        world: VIRTUAL_WORLD_NAME,
        uid,
        comment,
        content,
        position: placement.position,
        depth: placement.depth,
        role: placement.role,
        order: Number((placement.order + orderOffset).toFixed(4)),
        outletName: placement.outletName || '',
        disable: false,
        constant: false,
        sticky: 0,
        cooldown: 0,
        delay: 0,
    };
}

function applyAuxExtensionPrompts(l1Block, l0Block, placement = null) {
    const p = placement || resolveAuxPlacement(getSettings(), []);
    if (p.mode !== 'ext') {
        clearAuxExtensionPrompts();
        return;
    }
    setExtensionPrompt(PROMPT_KEY_L1, l1Block?.text || '', p.extPos, p.depth, false, p.role);
    setExtensionPrompt(PROMPT_KEY_L0, l0Block?.text || '', p.extPos, p.depth, false, p.role);
}

function clearAuxExtensionPrompts() {
    setExtensionPrompt(PROMPT_KEY_L1, '', extension_prompt_types.IN_PROMPT, 0, false, extension_prompt_roles.SYSTEM);
    setExtensionPrompt(PROMPT_KEY_L0, '', extension_prompt_types.IN_PROMPT, 0, false, extension_prompt_roles.SYSTEM);
}

// ============================================================================
// Core Continuous Heat × 3-Tier LOD Planner
// ============================================================================

function runHeatLODPlan({
    sortedEntries = [],
    recent = null,
    isDryRun = false,
    globalScanData = { trigger: 'normal' },
    timedEffects = null,
    testMode = false,
} = {}) {
    const t0 = performance.now();
    const s = getSettings();
    const eff = resolveEffectiveMode();
    const { newestFirst, turnIndex } = recent || collectRecentMessages(null, s.contextDepth);
    const combinedText = newestFirst.map(m => m.text).join('\n');
    const dynamicKeySet = new Set();
    const acuEntries = [];
    const pinnedEntries = [];
    const dynamicEntries = [];
    const corpus = [];
    const pinReasonByKey = new Map();

    for (const entry of sortedEntries) {
        if (!entry || entry.disable == true) continue;
        const info = resolveEntryRole(entry, s);
        if (info.role === 'acu') {
            acuEntries.push(entry);
        } else if (info.role === 'pinned') {
            if (passesRuntimeFilters(entry, globalScanData, timedEffects)) {
                pinnedEntries.push(entry);
                pinReasonByKey.set(getEntryKey(entry), info.reason);
            }
        } else if (info.role === 'dynamic') {
            // Keep document frequencies and the index stable when a turn changes eligibility.
            corpus.push(entry);
            if (passesRuntimeFilters(entry, globalScanData, timedEffects)) {
                dynamicKeySet.add(getEntryKey(entry));
                // Every evidence source, even decay and L0, obeys the secondary key rules.
                if (checkSecondaryKeys(combinedText, entry)) dynamicEntries.push(entry);
            }
        }
    }

    const pinnedKeySet = new Set(pinnedEntries.map((e) => getEntryKey(e)));

    if (!eff.active) {
        return {
            active: false,
            mode: 'legacy',
            isOverride: eff.isOverride,
            acuEntries,
            pinnedEntries,
            pinnedKeySet,
            dynamicKeySet,
            l2Keys: new Set(),
            l1Items: [],
            l0Items: [],
            heatStates: [],
            acuCount: acuEntries.length,
            pinnedCount: pinnedEntries.length,
            dynamicCount: dynamicEntries.length,
            elapsedMs: Math.round(performance.now() - t0),
            isDryRun,
            testMode,
        };
    }

    const index = getRecallIndex(corpus);
    const graph = index.graph;
    const dbState = s.useDatabaseContext !== false
        ? extractReadOnlyDatabaseContext(sortedEntries, s.dbContextMaxChars) : '';
    const chatId = getCurrentChatId() || '__default__';

    const maxL2 = Math.max(0, Math.min(30, Number(s.maxL2 ?? 6)));
    const maxL1 = Math.max(0, Math.min(20, Number(s.maxL1 ?? 5)));
    const l2Threshold = Math.max(40, Math.min(95, Number(s.l2Threshold ?? 70)));
    const l1Threshold = Math.max(5, Math.min(l2Threshold - 5, Number(s.l1Threshold ?? 30)));
    const heatDecay = Math.max(0.2, Math.min(0.92, Number(s.heatDecay ?? 0.65)));
    if (dynamicEntries.length === 0 || newestFirst.length === 0) {
        const emptyPlan = {
            active: true,
            mode: eff.mode,
            isOverride: eff.isOverride,
            acuEntries,
            pinnedEntries,
            pinnedKeySet,
            dynamicKeySet,
            pinReasonByKey,
            l2Keys: new Set(),
            l2Items: [],
            l1Items: [],
            l0Items: dynamicEntries.map((entry) => ({
                entry,
                entryKey: getEntryKey(entry),
                heat: 0,
                tier: 'L0',
                reason: 'idle',
                matchedKeys: [],
                inDegree: graph.inDegree.get(getEntryKey(entry)) || 0,
            })),
            heatStates: [],
            graph,
            dbState,
            acuCount: acuEntries.length,
            pinnedCount: pinnedEntries.length,
            dynamicCount: dynamicEntries.length,
            note: dynamicEntries.length === 0 ? '没有符合本轮条件的动态条目' : '暂无对话上下文',
            elapsedMs: Math.round(performance.now() - t0),
            isDryRun,
            testMode,
        };
        if (testMode) {
            const l0Preview = buildL0HorizonBlock(emptyPlan, pinnedKeySet, null);
            const placement = resolveAuxPlacement(s, sortedEntries);
            recordHeatDiagnostics(emptyPlan, pinnedEntries, null, l0Preview, placement);
        }
        return emptyPlan;
    }

    const { map: priorHeatMap } = getDecayedPriorHeatMap(chatId, turnIndex, heatDecay);
    const eligible = new Set(dynamicEntries.map(getEntryKey));
    const { hits, present } = recall(index, newestFirst, dbState, eligible);
    const stateByKey = new Map();
    const heatStates = dynamicEntries.map(entry => {
        const entryKey = getEntryKey(entry);
        const hit = hits.get(entryKey);
        const localHeat = hit?.heat || 0;
        const decayedHeat = priorHeatMap.get(entryKey)?.heat || 0;
        const dbMentioned = present.has(entryKey);
        const dbHeat = dbMentioned ? Math.min(l2Threshold - 1, 42) : 0;
        const heat = Math.max(decayedHeat, localHeat, dbHeat);
        const reason = !heat ? 'idle' : heat === localHeat ? hit.reason : heat === dbHeat ? 'db_state' : 'decay';
        const st = {
            entry, entryKey, localHeat, decayedHeat, dbMentioned, heat, reason,
            matchedKeys: hit?.matchedKeys || [],
            depth: hit?.depth || 0,
            via: '', tier: 'L0', inDegree: graph.inDegree.get(entryKey) || 0,
        };
        stateByKey.set(entryKey, st);
        return st;
    });

    // Only selected, directly supported L2 entries can propagate, and only one hop.
    const compareHeat = (a, b) => b.heat - a.heat || b.localHeat - a.localHeat
        || Number(b.dbMentioned) - Number(a.dbMentioned) || b.inDegree - a.inDegree;
    const seeds = heatStates.filter(st => st.heat >= l2Threshold).sort(compareHeat).slice(0, maxL2);
    for (const seed of seeds) {
        if (seed.localHeat < l2Threshold) continue;
        const edges = (graph.neighbors.get(seed.entryKey) || []).filter(nb => eligible.has(nb.key));
        const damping = Math.min(1, Math.sqrt(4 / Math.max(1, edges.length)));
        for (const nb of edges.slice(0, 3)) {
            const target = stateByKey.get(nb.key);
            const heat = Math.min(l2Threshold - 1, Math.round((28 + 12 * nb.weight) * damping));
            if (target && heat > target.heat) {
                target.heat = heat;
                target.reason = 'graph';
                target.via = getEntryTitle(seed.entry).slice(0, 14);
            }
        }
    }

    const ranked = [...heatStates].sort(compareHeat);
    const l2Items = [];
    const l2Keys = new Set();
    const l1Items = [];
    const l1Keys = new Set();
    const l0Items = [];

    for (const st of ranked) {
        if (st.heat >= l2Threshold && l2Items.length < maxL2) {
            st.tier = 'L2';
            l2Items.push(st);
            l2Keys.add(st.entryKey);
            continue;
        }

        if (st.heat >= l1Threshold && maxL1 > 0 && l1Items.length < maxL1) {
            st.tier = 'L1';
            l1Items.push(st);
            l1Keys.add(st.entryKey);
            continue;
        }

        st.tier = 'L0';
        l0Items.push(st);
    }

    const plan = {
        active: true,
        mode: eff.mode,
        isOverride: eff.isOverride,
        acuEntries,
        pinnedEntries,
        pinnedKeySet,
        dynamicKeySet,
        pinReasonByKey,
        l2Keys,
        l2Items,
        l1Items,
        l0Items,
        heatStates: ranked,
        graph,
        dbState,
        acuCount: acuEntries.length,
        pinnedCount: pinnedEntries.length,
        dynamicCount: dynamicEntries.length,
        elapsedMs: Math.round(performance.now() - t0),
        isDryRun,
        testMode,
        turnIndex,
    };

    if (testMode) {
        const fullSet = new Set([...pinnedKeySet, ...l2Keys]);
        const l1Block = buildL1BriefBlock(plan, fullSet);
        const l0Block = buildL0HorizonBlock(plan, fullSet, l1Block?.includedKeys || l1Keys);
        const placement = resolveAuxPlacement(s, sortedEntries);
        recordHeatDiagnostics(plan, [...pinnedEntries, ...l2Items.map((x) => x.entry)], l1Block, l0Block, placement);
    }

    return plan;
}

// ============================================================================
// Official ST Hooks: generate_interceptor + WORLDINFO_SCAN_DONE
// ============================================================================

function smartWorldInfoInterceptor(coreChat, contextSize, abort, type) {
    pendingScan = null;
    clearAuxExtensionPrompts();
    if (!resolveEffectiveMode().active) return;
    // Capture the turn before history trimming. ST supplies the actual sorted entries,
    // delay and cooldown only at WORLDINFO_SCAN_DONE. Score once there.
    pendingScan = {
        recent: collectRecentMessages(coreChat, getSettings().contextDepth),
        trigger: GENERATION_TYPE_TRIGGERS.includes(type) ? type : 'normal',
        ts: Date.now(),
    };
}
globalThis.smartWorldInfoInterceptor = smartWorldInfoInterceptor;

async function onWorldInfoScanDone(args) {
    try {
        if (!args || !args.activated || !(args.activated.entries instanceof Map)) return;
        // Always strip previous-pass virtual L1/L0 entries before processing
        args.activated.entries.delete(VIRTUAL_L1_KEY);
        args.activated.entries.delete(VIRTUAL_L0_KEY);

        const eff = resolveEffectiveMode();
        const isFinalPass = !args.state?.next;

        if (!eff.active) {
            pendingScan = null;
            clearAuxExtensionPrompts();
            if (isFinalPass) {
                const sorted = args.sortedEntries || [];
                const acuCount = sorted.filter((e) => !e.disable && isAcuPrefixEntry(e)).length;
                recordDiagnosticsObject({
                    active: false,
                    mode: 'legacy',
                    acuCount,
                    pinnedCount: 0,
                    l2Count: 0,
                    l1Count: 0,
                    l0Count: 0,
                    totalActivated: args.activated.entries.size,
                    elapsedMs: 0,
                    timestamp: new Date().toLocaleTimeString(),
                    radarItems: [...args.activated.entries.values()].map((e) => ({
                        title: getEntryTitle(e),
                        world: e.world || '',
                        tier: isAcuPrefixEntry(e) ? 'ACU' : 'NATIVE',
                        heat: 100,
                        reason: isAcuPrefixEntry(e) ? 'acu' : 'native',
                    })),
                });
            }
            return;
        }

        const scan = pendingScan && Date.now() - pendingScan.ts < 30_000 ? pendingScan : null;
        if (!scan && !isFinalPass) return;
        const plan = scan?.plan || runHeatLODPlan({
            sortedEntries: args.sortedEntries || [],
            recent: scan?.recent,
            globalScanData: { trigger: scan?.trigger || 'normal' },
            isDryRun: !scan,
            timedEffects: args.timedEffects || null,
        });
        if (scan) scan.plan = plan;

        const sorted = args.sortedEntries || [];
        const entryByKey = new Map(sorted.map((e) => [getEntryKey(e), e]));

        // 1. Prune dynamic entries not in L2 (even if originally marked constant in legacy ST!)
        //    Always preserve 100% ACU entries, Pinned Full entries, @@activate, and active native sticky.
        for (const [key, entry] of [...args.activated.entries.entries()]) {
            if (isVirtualAuxEntry(entry)) continue;
            if (isAcuPrefixEntry(entry)) continue;
            if (plan.pinnedKeySet.has(key)) continue;
            if (Array.isArray(entry.decorators) && entry.decorators.includes('@@activate')) continue;
            if (args.timedEffects?.isEffectActive?.('sticky', entry)) continue;
            if (entry.delayUntilRecursion && (args.state?.loopCount || 0) > 1) continue;
            if (plan.dynamicKeySet.has(key) && !plan.l2Keys.has(key)) {
                args.activated.entries.delete(key);
            }
        }

        // 2. Ensure ALL Pinned Full entries (worldview / rules / core locations / manual 📌) are injected full-text!
        for (const key of plan.pinnedKeySet) {
            if (!args.activated.entries.has(key)) {
                const entry = entryByKey.get(key);
                if (entry && !entry.disable && !isAcuPrefixEntry(entry)) {
                    args.activated.entries.set(key, entry);
                }
            }
        }

        // 3. Ensure ALL L2 high-heat entries are injected full-text!
        for (const key of plan.l2Keys) {
            if (!args.activated.entries.has(key)) {
                const entry = entryByKey.get(key);
                if (entry && !entry.disable && !isAcuPrefixEntry(entry)) {
                    args.activated.entries.set(key, entry);
                }
            }
        }

        // 4. On final scan pass, apply exact zero-overlap L1 Brief + L0 Horizon (native WI slot or ext prompt)
        if (isFinalPass) {
            const realActivatedSnapshot = [...args.activated.entries.values()];
            const l1Block = buildL1BriefBlock(plan, args.activated.entries);
            const l0Block = buildL0HorizonBlock(plan, args.activated.entries, l1Block?.includedKeys || null);
            const placement = resolveAuxPlacement(getSettings(), sorted);

            if (placement.mode === 'wi') {
                clearAuxExtensionPrompts();
                if (l1Block?.text) {
                    args.activated.entries.set(
                        VIRTUAL_L1_KEY,
                        createVirtualWiEntry('l1', '[SmartWI] L1 中景精华摘要', l1Block.text, placement, 0),
                    );
                }
                if (l0Block?.text) {
                    args.activated.entries.set(
                        VIRTUAL_L0_KEY,
                        createVirtualWiEntry('l0', '[SmartWI] L0 远景名片', l0Block.text, placement, 0.01),
                    );
                }
            } else {
                applyAuxExtensionPrompts(l1Block, l0Block, placement);
            }

            recordHeatDiagnostics(plan, realActivatedSnapshot, l1Block, l0Block, placement);
            if (scan && plan.turnIndex !== undefined) {
                commitHeatSnapshot(getCurrentChatId(), plan.turnIndex, plan.heatStates);
            }
            pendingScan = null;
        }
    } catch (err) {
        pendingScan = null;
        console.warn('[SmartWorldInfo] WORLDINFO_SCAN_DONE handler warning:', err);
    }
}

function recordHeatDiagnostics(plan, activatedFullEntries, l1Block, l0Block, placement = null) {
    if (!plan) return;
    if (plan.isDryRun && lastDiagnostics && !lastDiagnostics.isDryRun && !lastDiagnostics.testMode) return;

    const radarItems = [];
    const l1Included = l1Block?.includedKeys || new Set();
    const l0Included = l0Block?.includedKeys || new Set();

    // 1. Dynamic entries in L2 + L1 + top warm L0 entries (sorted by heat desc)
    for (const st of (plan.heatStates || [])) {
        if (st.tier === 'L2' || l1Included.has(st.entryKey) || (l0Included.has(st.entryKey) && st.heat > 0)) {
            radarItems.push({
                title: getEntryTitle(st.entry),
                world: st.entry.world || '',
                tier: st.tier,
                heat: st.heat,
                reason: st.reason,
                via: st.via,
                matchedKeys: st.matchedKeys || [],
                depth: st.depth,
            });
        }
    }

    // 2. Pinned Full entries (shown clearly as 常驻全段)
    for (const entry of (plan.pinnedEntries || [])) {
        radarItems.push({
            title: getEntryTitle(entry),
            world: entry.world || '',
            tier: 'PINNED',
            heat: 100,
            reason: plan.pinReasonByKey?.get(getEntryKey(entry)) || 'pinned',
            via: '',
            matchedKeys: [],
        });
    }

    // 3. ACU database entries that were activated natively
    for (const entry of (activatedFullEntries || [])) {
        if (!isVirtualAuxEntry(entry) && isAcuPrefixEntry(entry)) {
            radarItems.push({
                title: getEntryTitle(entry),
                world: entry.world || '',
                tier: 'ACU',
                heat: 100,
                reason: 'acu',
                via: '',
                matchedKeys: [],
            });
        }
    }

    recordDiagnosticsObject({
        ...plan,
        auxPlacementLabel: placement?.label || '',
        l2Count: plan.l2Items?.length ?? 0,
        l1Count: l1Block?.count ?? 0,
        l1Chars: l1Block?.chars ?? 0,
        l1Preview: l1Block?.text || '',
        l0Count: l0Block?.count ?? 0,
        l0TotalRemaining: l0Block?.totalPoolRemaining ?? 0,
        l0Chars: l0Block?.chars ?? 0,
        l0Preview: l0Block?.text || '',
        timestamp: new Date().toLocaleTimeString(),
        radarItems,
        totalActivated: (activatedFullEntries || []).filter((e) => !isVirtualAuxEntry(e)).length,
    });
}

function recordDiagnosticsObject(diag) {
    lastDiagnostics = diag;
    syncAllSurfaces();
}

// ============================================================================
// AI Lore Card Compiler (Clean 3-Tuple: category + L0 card + L1 brief)
// ============================================================================

function pushCompileLog(text, level = 'info') {
    compileState.logs.push({ ts: new Date().toLocaleTimeString(), text, level });
    if (compileState.logs.length > 40) compileState.logs.shift();
}

function stopOngoingCompilation() {
    if (!compileState.running) return;
    compileState.aborted = true;
    try { compileState.controller?.abort(); } catch { /* ignore */ }
    pushCompileLog('⏹ 正在停止编译…', 'err');
    renderCompileProgressUI();
}

async function compileEntriesToCards(entriesToCompile, { forceAll = false } = {}) {
    if (compileState.running) {
        return { ok: false, error: '当前已有编译任务在运行中，请等待完成或先点击停止。', compiled: 0, skipped: 0, failed: 0 };
    }

    const s = getSettings();
    const modelName = String(s.model || '').trim();
    if (!modelName) {
        compileState.visible = true;
        compileState.running = false;
        compileState.lastError = '请先在「编译模型」页填写或拉取一个小模型名称。';
        compileState.logs = [{ ts: new Date().toLocaleTimeString(), text: '✗ 未配置小模型名称，请先前往「编译模型」页选择模型。', level: 'err' }];
        renderCompileProgressUI();
        return { ok: false, error: compileState.lastError, compiled: 0, skipped: 0, failed: 0 };
    }

    const cards = getCardsStore();
    const todo = [];
    let skipped = 0;

    for (const entry of entriesToCompile) {
        const entryKey = getEntryKey(entry);
        const hash = getEntryContentHash(entry);
        const prev = cards[entryKey];
        if (!forceAll && prev && prev.card && (prev.source === 'manual' || (prev.hash === hash && prev.brief && prev.category))) {
            skipped++;
            continue;
        }
        todo.push({ entry, entryKey, hash });
    }

    if (todo.length === 0) {
        compileState.visible = true;
        compileState.running = false;
        compileState.total = 0;
        compileState.processed = 0;
        compileState.compiled = 0;
        compileState.skipped = skipped;
        compileState.failed = 0;
        compileState.lastError = '';
        compileState.startedAt = Date.now();
        compileState.finishedAt = Date.now();
        compileState.logs = [{ ts: new Date().toLocaleTimeString(), text: `✓ 全部 ${skipped} 条均已有最新名片，无需重复编译（单条可点卡片右上角 🪄 强制重编）。`, level: 'ok' }];
        renderCompileProgressUI();
        return { ok: true, compiled: 0, skipped, failed: 0 };
    }

    const BATCH_SIZE = 4;
    const batchTotal = Math.ceil(todo.length / BATCH_SIZE);
    const ctrl = new AbortController();

    Object.assign(compileState, {
        running: true,
        aborted: false,
        controller: ctrl,
        total: todo.length,
        processed: 0,
        compiled: 0,
        skipped,
        failed: 0,
        batchIndex: 0,
        batchTotal,
        currentTitles: [],
        model: modelName,
        startedAt: Date.now(),
        finishedAt: 0,
        lastError: '',
        logs: [],
        visible: true,
    });
    pushCompileLog(`▶ 开始编译 ${todo.length} 条（跳过 ${skipped} 条）· 模型: ${modelName}`, 'info');
    renderCompileProgressUI();
    syncWorldInfoStrip();

    const compileSystem =
        '你是一个客观的「世界书景深档案压缩器」。请把每条设定提炼为两级景深名片，不做道德评判，严格只输出纯 JSON 数组，每个元素格式：{"idx":0,"category":"世界观|规则|地点|系统|人物|势力|物品|事件|设定","card":"35~50字 L0 远景一句话身份关系与核心印象","brief":"110~160字 L1 中景精华摘要（外貌/性格/关键背景/核心要点）"}。';

    let consecutiveFails = 0;

    try {
        for (let offset = 0; offset < todo.length; offset += BATCH_SIZE) {
            if (compileState.aborted || ctrl.signal.aborted) break;

            const batch = todo.slice(offset, offset + BATCH_SIZE);
            const bIdx = Math.floor(offset / BATCH_SIZE) + 1;
            const titles = batch.map((it) => getEntryTitle(it.entry).slice(0, 16));
            compileState.batchIndex = bIdx;
            compileState.currentTitles = titles;
            pushCompileLog(`⏳ 第 ${bIdx}/${batchTotal} 批：${titles.join('、')}…`, 'info');
            renderCompileProgressUI();
            syncWorldInfoStrip();

            const batchText = batch.map((it, i) => {
                const title = getEntryTitle(it.entry).slice(0, 50);
                const keys = Array.isArray(it.entry.key) && it.entry.key.length ? ` | 关键词: ${it.entry.key.slice(0, 8).join(', ')}` : '';
                const body = String(it.entry.content || '').replace(/\s+/g, ' ').slice(0, 1400);
                return `[${i}] 标题: ${title}${keys}\n正文: ${body}`;
            }).join('\n---\n');

            const tBatch = performance.now();
            const res = await callSmallLLM(s, {
                messages: [
                    { role: 'system', content: compileSystem },
                    { role: 'user', content: `请为以下 ${batch.length} 条设定生成 JSON 数组（必须保留 idx 0..${batch.length - 1}）：\n\n${batchText}` },
                ],
                temperature: 0.15,
                maxTokens: 4096,
                timeoutMs: 45_000,
                signal: ctrl.signal,
            });
            const sec = ((performance.now() - tBatch) / 1000).toFixed(1);

            if (res.aborted || compileState.aborted) {
                pushCompileLog('⏹ 编译已被手动停止。', 'err');
                break;
            }

            if (!res.ok) {
                compileState.failed += batch.length;
                compileState.processed += batch.length;
                compileState.lastError = res.reason || '请求失败';
                consecutiveFails++;
                pushCompileLog(`✗ 第 ${bIdx}/${batchTotal} 批失败 (${sec}s)：${compileState.lastError}`, 'err');
                renderCompileProgressUI();
                if (consecutiveFails >= 2 && compileState.compiled === 0) {
                    pushCompileLog('⚠ 连续 2 批均失败，已自动中止，请检查「编译模型」页配置或切换更快的小模型。', 'err');
                    break;
                }
                continue;
            }

            if (res.hasReasoningOnly) {
                compileState.failed += batch.length;
                compileState.processed += batch.length;
                compileState.lastError = '小模型深度思考耗尽了 Token（返回正文为空，建议开启「关闭深度思考」或换非深度思考模型）';
                consecutiveFails++;
                pushCompileLog(`✗ 第 ${bIdx}/${batchTotal} 批失败 (${sec}s)：${compileState.lastError}`, 'err');
                renderCompileProgressUI();
                if (consecutiveFails >= 2 && compileState.compiled === 0) {
                    pushCompileLog('⚠ 连续 2 批均因思考链耗尽失败，已自动中止。', 'err');
                    break;
                }
                continue;
            }

            const cleaned = stripReasoningAndFences(res.rawReply);
            let arr = null;
            try {
                const parsed = JSON.parse(cleaned);
                arr = Array.isArray(parsed) ? parsed : (parsed?.items || parsed?.cards || parsed?.data || null);
            } catch {
                const m = cleaned.match(/\[[\s\S]*\]/);
                if (m) {
                    try { arr = JSON.parse(m[0]); } catch { arr = null; }
                }
            }

            if (!Array.isArray(arr)) {
                compileState.failed += batch.length;
                compileState.processed += batch.length;
                compileState.lastError = !cleaned
                    ? '小模型返回空内容'
                    : (res.finishReason === 'length'
                        ? '小模型输出被截断导致 JSON 不完整'
                        : `小模型返回非 JSON 数组：${cleaned.slice(0, 60)}`);
                consecutiveFails++;
                pushCompileLog(`✗ 第 ${bIdx}/${batchTotal} 批解析失败 (${sec}s)：${compileState.lastError}`, 'err');
                renderCompileProgressUI();
                if (consecutiveFails >= 2 && compileState.compiled === 0) {
                    pushCompileLog('⚠ 连续 2 批解析失败，已自动中止。', 'err');
                    break;
                }
                continue;
            }

            const now = Date.now();
            let batchOk = 0;
            for (const obj of arr) {
                const idx = Number(obj?.idx);
                if (!Number.isInteger(idx) || idx < 0 || idx >= batch.length) continue;
                const src = batch[idx];
                const card = String(obj.card || '').trim().slice(0, 120);
                const brief = String(obj.brief || '').trim().slice(0, 320);
                const category = String(obj.category || '设定').trim().slice(0, 12);
                if (!card) continue;
                cards[src.entryKey] = {
                    hash: src.hash,
                    category,
                    card,
                    brief: brief || card,
                    source: 'ai',
                    updatedAt: now,
                };
                compileState.compiled++;
                batchOk++;
            }
            const batchMiss = Math.max(0, batch.length - batchOk);
            compileState.failed += batchMiss;
            compileState.processed += batch.length;
            consecutiveFails = batchOk > 0 ? 0 : consecutiveFails + 1;
            pushCompileLog(`✓ 第 ${bIdx}/${batchTotal} 批完成 (${sec}s)：成功 ${batchOk}/${batch.length} 条`, batchOk > 0 ? 'ok' : 'err');
            saveSettingsDebounced();
            renderCompileProgressUI();
            if (activeTab === 'cards') renderCardsTab();
        }
    } finally {
        compileState.running = false;
        compileState.controller = null;
        compileState.currentTitles = [];
        compileState.finishedAt = Date.now();
        if (compileState.compiled > 0) {
            try { await saveSettings(); } catch { /* ignore */ }
        }
        const totalSec = ((compileState.finishedAt - compileState.startedAt) / 1000).toFixed(1);
        pushCompileLog(
            compileState.aborted
                ? `⏹ 已停止：已保存 ${compileState.compiled} 条 · 失败 ${compileState.failed} 条 (${totalSec}s)`
                : `🏁 结束：成功 ${compileState.compiled} 条 · 跳过 ${compileState.skipped} 条 · 失败 ${compileState.failed} 条 (${totalSec}s)`,
            compileState.failed > 0 && compileState.compiled === 0 ? 'err' : 'ok',
        );
        renderCompileProgressUI();
        syncWorldInfoStrip();
        if (activeTab === 'cards') renderCardsTab();
    }

    return {
        ok: compileState.compiled > 0 || (compileState.failed === 0 && !compileState.aborted),
        aborted: compileState.aborted,
        compiled: compileState.compiled,
        skipped: compileState.skipped,
        failed: compileState.failed,
        error: compileState.failed > 0 ? compileState.lastError : '',
    };
}

// ============================================================================
// UI Layer (Pure Monochrome OLED, 5 Crisp Tabs, Pin Toggle, Heat Radar)
// ============================================================================

const MODE_SHORT = { l1: '本地算法', legacy: '原生' };
const MODE_LABELS = { l1: '本地算法召回', legacy: '酒馆原生' };

const TIER_BADGES = {
    L2: { text: 'L2 全文', cls: 'swi-tag-bright' },
    L1: { text: 'L1 摘要', cls: 'swi-tag-mid' },
    L0: { text: 'L0 远景', cls: 'swi-tag-muted' },
    PINNED: { text: '常驻全段', cls: 'swi-tag-mid' },
    ACU: { text: 'ACU', cls: 'swi-tag-muted' },
    NATIVE: { text: '原生', cls: 'swi-tag-muted' },
};

const REASON_LABELS = {
    title: '标题命中',
    keyword: '关键词',
    regex: '正则命中',
    weak: '弱匹配',
    lexical: '正文线索',
    combined: '多项命中',
    follow_up: '承接追问',
    recent: '近期提及',
    decay: '余温衰减',
    graph: '图谱辐射',
    db_state: '数据库在场',
    manual_pin: '手动钉选',
    title_rule: '标题归类',
    wrapper: '结构标签',
    decorator: '强制激活',
    legacy_const: '旧常驻',
    acu: '数据库透传',
    native: '原生',
    idle: '底景',
};

function formatReasonLabel(reason, via) {
    if (reason && reason.startsWith('cat:')) return `分类·${reason.slice(4)}`;
    if (reason === 'graph' && via) return `图谱←${via}`;
    return REASON_LABELS[reason] || reason || '';
}

function notifyToast(type, msg) {
    try {
        if (window.toastr && typeof window.toastr[type] === 'function') {
            window.toastr[type](msg, '智能世界书');
            return;
        }
    } catch { /* ignore */ }
    console.info('[SmartWorldInfo]', msg);
}

function setSmartModeEnabled(nextEnabled) {
    const s = getSettings();
    const eff = resolveEffectiveMode();
    if (eff.isOverride && eff.charKey) delete s.characterOverrides[eff.charKey];
    s.enabled = Boolean(nextEnabled);
    if (!s.enabled) clearAuxExtensionPrompts();
    saveSettingsDebounced();
    syncAllSurfaces();
    notifyToast('info', s.enabled ? '已开启本地算法召回' : '已切回酒馆原生世界书');
}

// ---------- World Info Single-Line Strip ----------

function mountWorldInfoStrip() {
    try {
        const holder = document.getElementById('wi-holder');
        if (!holder) return;
        document.getElementById('asakura-smart-wi-strip')?.remove();
        document.getElementById('asakura-smart-wi-root')?.remove();
        if (document.getElementById('smart-wi-strip')) {
            syncWorldInfoStrip();
            return;
        }

        const strip = document.createElement('div');
        strip.id = 'smart-wi-strip';
        strip.className = 'swi-wi-strip';
        strip.innerHTML = `
            <div class="swi-wi-left">
                <label class="checkbox_label margin0 swi-wi-check" title="勾选使用本地算法，取消后使用酒馆原生世界书">
                    <input type="checkbox" id="swi-wi-quick-toggle" />
                    <span>智能召回</span>
                </label>
                <span id="swi-wi-mode-badge" class="swi-wi-badge">本地算法</span>
            </div>
            <div class="swi-wi-actions">
                <div id="swi-wi-open-test" class="menu_button menu_button_icon swi-wi-btn-icon" title="测试当前聊天景深热度">
                    <i class="fa-solid fa-flask"></i>
                </div>
                <div id="swi-wi-open-settings" class="menu_button menu_button_icon swi-wi-btn" title="打开智能世界书设置、常驻钉选与名片库">
                    <i class="fa-solid fa-sliders"></i>
                    <span>设置</span>
                </div>
            </div>
        `;
        holder.insertBefore(strip, holder.firstChild);

        strip.querySelector('#swi-wi-quick-toggle')?.addEventListener('change', (e) => {
            setSmartModeEnabled(Boolean(e.target.checked));
        });
        strip.querySelector('#swi-wi-open-settings')?.addEventListener('click', () => {
            openSmartWIModal('strategy');
        });
        strip.querySelector('#swi-wi-open-test')?.addEventListener('click', async () => {
            await openSmartWIModal('diag');
            handleTestRecall();
        });

        syncWorldInfoStrip();
    } catch (err) {
        console.debug('[SmartWorldInfo] mountWorldInfoStrip deferred:', err);
    }
}

function syncWorldInfoStrip() {
    try {
        const chk = document.getElementById('swi-wi-quick-toggle');
        const badge = document.getElementById('swi-wi-mode-badge');
        if (!chk) return;
        const eff = resolveEffectiveMode();
        chk.checked = eff.active;
        if (badge) {
            if (compileState.running) {
                badge.textContent = `编译 ${compileState.processed}/${compileState.total}`;
                badge.classList.add('is-on');
            } else {
                badge.textContent = eff.isOverride ? `卡·${MODE_SHORT[eff.mode] || eff.mode}` : (MODE_SHORT[eff.mode] || eff.mode);
                badge.classList.toggle('is-on', eff.active);
            }
        }
    } catch { /* ignore */ }
}

// ---------- Monochrome OLED 4-Tab Modal ----------

function buildPopupHtml() {
    return `
<div id="smart-wi-modal" class="swi-modal">
  <div class="swi-top">
    <div class="swi-head-row">
      <div class="swi-brand">
        <span class="swi-brand-star">✦</span>
        <span class="swi-brand-title">智能世界书 · 本地召回</span>
        <span class="swi-brand-ver">v3.3</span>
      </div>
    </div>

    <div class="swi-segbar" role="tablist">
      <button type="button" class="swi-segbar__btn" data-tab="strategy" role="tab">策略</button>
      <button type="button" class="swi-segbar__btn" data-tab="cards" role="tab">名片</button>
      <button type="button" class="swi-segbar__btn" data-tab="model" role="tab">编译模型</button>
      <button type="button" class="swi-segbar__btn" data-tab="diag" role="tab">诊断</button>
    </div>
  </div>

  <div class="swi-body">
    <!-- TAB 1: Strategy (Streamlined Continuous Heat × LOD) -->
    <div class="swi-pane" data-pane="strategy">
      <div class="swi-group">
        <div class="swi-group-title">本地算法召回</div>
        <div class="swi-row-desc">优先匹配标题和关键词，再按正文线索、近期对话和条目关联排序。匹配和诊断均在本地完成，无需配置模型。可在「诊断」查看命中依据。</div>
        <div class="swi-row">
          <div class="swi-row-info">
            <div class="swi-row-label">当前角色独立覆盖</div>
            <div class="swi-row-desc">角色：<span id="swi-cur-char-name">未选择角色</span></div>
          </div>
          <div class="swi-row-ctrl">
            <select id="swi-char-override" class="text_pole">
              <option value="inherit">跟随全局开关</option>
              <option value="off">强制用回原生老模式</option>
              <option value="l1">此卡启用本地算法</option>
            </select>
          </div>
        </div>
        <div class="swi-row swi-row-check">
          <div class="swi-row-info">
            <div class="swi-row-label">只读联动数据库状态</div>
            <div class="swi-row-desc">按数据库中的人物和场景名称补充相关摘要，保留数据库原文</div>
          </div>
          <label class="checkbox_label margin0"><input type="checkbox" id="swi-use-db-context" /></label>
        </div>
      </div>

      <div class="swi-group">
        <div class="swi-group-title">常驻全段规则（取代旧蓝/绿灯）</div>
        <div class="swi-row-desc">本系统不区分蓝绿灯：仅「常驻全段」锁定完整正文（如世界观、规则、核心地点），其余条目全部进入连续热度景深池。也可在「名片」页对任意单条一键 📌 钉选或解除。</div>
        <div class="swi-stack-field">
          <label for="swi-pinned-categories">自动常驻全段的分类（逗号分隔）</label>
          <input type="text" id="swi-pinned-categories" class="text_pole" />
        </div>
        <div class="swi-stack-field">
          <label for="swi-pinned-keywords">自动常驻全段的标题关键词（逗号分隔）</label>
          <input type="text" id="swi-pinned-keywords" class="text_pole" />
        </div>
        <div class="swi-row swi-row-check">
          <div class="swi-row-info">
            <div class="swi-row-label">兼容模式：未分类时也暂留原卡常驻条目为 📌</div>
            <div class="swi-row-desc">关闭（推荐）= 彻底打破蓝绿灯，按上方分类/关键词 + 手动 📌 判定；开启 = 先沿用原卡常驻再手动放池</div>
          </div>
          <label class="checkbox_label margin0"><input type="checkbox" id="swi-inherit-legacy-const" /></label>
        </div>
      </div>

      <div class="swi-group">
        <div class="swi-group-title">连续热度 × 三级景深（L2 全文 / L1 摘要 / L0 名片）</div>
        <div class="swi-num-grid swi-num-grid-3">
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">L2 全文上限</span>
            <input type="number" id="swi-max-l2" class="text_pole" min="0" max="30" step="1" />
            <span class="swi-num-tile__hint">近景完整正文条数</span>
          </label>
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">L1 摘要上限</span>
            <input type="number" id="swi-max-l1" class="text_pole" min="0" max="20" step="1" />
            <span class="swi-num-tile__hint">中景余温（填 0 关）</span>
          </label>
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">L0 远景上限</span>
            <input type="number" id="swi-max-l0" class="text_pole" min="0" max="200" step="5" />
            <span class="swi-num-tile__hint">底景名片（填 0 关）</span>
          </label>
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">L2 聚焦阈值 (°)</span>
            <input type="number" id="swi-l2-threshold" class="text_pole" min="40" max="95" step="5" />
            <span class="swi-num-tile__hint">≥ 此热度注完整正文</span>
          </label>
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">L1 余温阈值 (°)</span>
            <input type="number" id="swi-l1-threshold" class="text_pole" min="5" max="85" step="5" />
            <span class="swi-num-tile__hint">≥ 此热度注精华摘要</span>
          </label>
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">每轮衰减系数</span>
            <input type="number" id="swi-heat-decay" class="text_pole" min="0.2" max="0.92" step="0.05" />
            <span class="swi-num-tile__hint">越接近 1 余温越久</span>
          </label>
        </div>

        <div class="swi-num-grid">
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">扫描对话楼层</span>
            <input type="number" id="swi-context-depth" class="text_pole" min="1" max="12" step="1" />
            <span class="swi-num-tile__hint">仅在本地匹配最近几条消息</span>
          </label>
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">L1 / L0 注入位置</span>
            <select id="swi-aux-pos" class="text_pole">
              <option value="wi_after">角色定义后（角色条目后 · 推荐）</option>
              <option value="after_entry">紧跟指定世界书条目后面（自定义锚点）</option>
              <option value="wi_before">角色定义前（World Info Before）</option>
              <option value="custom_wi">自定义世界书位置（位置/深度/角色/顺序）</option>
              <option value="depth">指定聊天深度 @D（扩展注入）</option>
              <option value="after">提示词后（扩展注入）</option>
              <option value="before">提示词前（扩展注入）</option>
            </select>
            <span class="swi-num-tile__hint">L2 与常驻全段走条目原位置</span>
          </label>
        </div>

        <div id="swi-aux-anchor-box" class="swi-subpanel" style="display:none;">
          <div class="swi-stack-field">
            <label for="swi-aux-anchor-select">从当前世界书选择锚点条目（放在该条目正后方）</label>
            <select id="swi-aux-anchor-select" class="text_pole">
              <option value="">-- 正在读取当前世界书条目… --</option>
            </select>
          </div>
          <div class="swi-stack-field">
            <label for="swi-aux-anchor-title">或手动填写锚点条目标题/关键词（跨卡通用）</label>
            <input type="text" id="swi-aux-anchor-title" class="text_pole" placeholder="例如：角色条目名 / 世界观-地点 / 领居天团头" />
          </div>
          <div class="swi-row-desc">L1 摘要与 L0 名片会自动继承该条目的位置、深度与角色，紧贴在其正后方插入；切换到无该条目的卡时自动回退到「角色定义后」。</div>
        </div>

        <div id="swi-aux-custom-wi-box" class="swi-subpanel" style="display:none;">
          <div class="swi-num-grid">
            <label class="swi-num-tile">
              <span class="swi-num-tile__k">世界书插入位置</span>
              <select id="swi-aux-custom-wi-pos" class="text_pole">
                <option value="1">角色定义后（After Char）</option>
                <option value="0">角色定义前（Before Char）</option>
                <option value="5">示例对话前（EM Top）</option>
                <option value="6">示例对话后（EM Bottom）</option>
                <option value="2">作者注释前（AN Top）</option>
                <option value="3">作者注释后（AN Bottom）</option>
                <option value="4">聊天深度 @D（At Depth）</option>
              </select>
            </label>
            <label class="swi-num-tile">
              <span class="swi-num-tile__k">插入顺序 (Order)</span>
              <input type="number" id="swi-aux-order" class="text_pole" min="0" max="9999" step="1" />
              <span class="swi-num-tile__hint">数字越大越靠后（默认 999）</span>
            </label>
          </div>
        </div>

        <div id="swi-aux-order-only-wrap" class="swi-stack-field" style="display:none;">
          <label for="swi-aux-order-simple">插入顺序 Order（数字越大越靠后，默认 999 排在同位置末尾）</label>
          <input type="number" id="swi-aux-order-simple" class="text_pole" min="0" max="9999" step="1" />
        </div>

        <div id="swi-aux-depth-wrap" class="swi-subpanel" style="display:none;">
          <div class="swi-num-grid">
            <label class="swi-num-tile">
              <span class="swi-num-tile__k">注入深度 (@D)</span>
              <input type="number" id="swi-aux-depth" class="text_pole" min="0" max="20" step="1" />
              <span class="swi-num-tile__hint">0 = 最新消息后，默认 4</span>
            </label>
            <label class="swi-num-tile">
              <span class="swi-num-tile__k">消息角色 (Role)</span>
              <select id="swi-aux-role" class="text_pole">
                <option value="0">SYSTEM</option>
                <option value="1">USER</option>
                <option value="2">ASSISTANT</option>
              </select>
            </label>
          </div>
        </div>

        <details class="swi-adv-details">
          <summary>高级：L1/L0 未编译回退字数与远景引导抬头</summary>
          <div class="swi-adv-body">
            <div class="swi-num-grid">
              <label class="swi-num-tile">
                <span class="swi-num-tile__k">L1 摘要回退字数</span>
                <input type="number" id="swi-l1-chars" class="text_pole" min="80" max="300" step="20" />
              </label>
              <label class="swi-num-tile">
                <span class="swi-num-tile__k">L0 名片回退字数</span>
                <input type="number" id="swi-l0-chars" class="text_pole" min="12" max="160" step="6" />
              </label>
            </div>
            <div class="swi-stack-field">
              <label for="swi-l0-header">L0 远景名片引导抬头</label>
              <textarea id="swi-l0-header" class="text_pole" rows="2"></textarea>
            </div>
          </div>
        </details>
      </div>

      <div class="swi-group">
        <div class="swi-group-title">数据库硬隔离</div>
        <div class="swi-row swi-row-check">
          <div class="swi-row-info">
            <div class="swi-row-label">透传数据库条目（100% 原生隔离）</div>
            <div class="swi-row-desc">命中下方前缀的数据库条目绝不进热度池、绝不压缩、不干扰填表</div>
          </div>
          <label class="checkbox_label margin0"><input type="checkbox" id="swi-acu-protect" /></label>
        </div>
        <div class="swi-stack-field">
          <label for="swi-acu-prefixes">受保护数据库前缀（逗号分隔）</label>
          <input type="text" id="swi-acu-prefixes" class="text_pole" />
        </div>
      </div>
    </div>

    <!-- TAB 2: Entries, Pinning & Lore Cards -->
    <div class="swi-pane" data-pane="cards" style="display:none;">
      <div class="swi-group">
        <div class="swi-group-title">条目景深与名片库（常驻钉选 📌 · 预览 · 微调）</div>
        <div class="swi-row-desc">无需编译即可本地召回。手动点击 AI 编译或单条魔杖按钮会将对应条目发给编译模型。</div>
        <div id="swi-cards-summary" class="swi-row-desc">正在读取当前世界书条目…</div>
        <div class="swi-cards-toolbar">
          <div id="swi-compile-cards-btn" class="menu_button menu_button_icon swi-btn-primary">
            <i id="swi-compile-cards-icon" class="fa-solid fa-wand-magic-sparkles"></i>
            <span id="swi-compile-cards-label">AI 编译缺失名片</span>
          </div>
          <div id="swi-stop-compile-btn" class="menu_button menu_button_icon swi-fit-btn" style="display:none;" title="立即停止当前编译">
            <i class="fa-solid fa-stop"></i>
            <span>停止</span>
          </div>
          <div id="swi-export-cards-btn" class="menu_button menu_button_icon swi-fit-btn" title="导出名片与钉选 JSON">
            <i class="fa-solid fa-file-export"></i>
            <span>导出</span>
          </div>
          <div id="swi-import-cards-btn" class="menu_button menu_button_icon swi-fit-btn" title="导入名片与钉选 JSON">
            <i class="fa-solid fa-file-import"></i>
            <span>导入</span>
          </div>
          <div id="swi-clear-cards-btn" class="menu_button menu_button_icon swi-fit-btn" title="清空已编译名片缓存">
            <i class="fa-solid fa-trash-can"></i>
          </div>
          <input type="file" id="swi-import-cards-file" accept=".json,application/json" style="display:none;" />
        </div>
        <div id="swi-compile-panel" class="swi-compile-panel" style="display:none;"></div>
        <input type="text" id="swi-cards-search" class="text_pole swi-cards-search" placeholder="搜索条目标题、分类、L0 名片或 L1 摘要…" />
        <div id="swi-cards-filters" class="swi-filter-bar">
          <button type="button" class="swi-filter-pill is-active" data-filter="all">全部</button>
          <button type="button" class="swi-filter-pill" data-filter="pinned">📌 常驻全段</button>
          <button type="button" class="swi-filter-pill" data-filter="dynamic">🔥 动态景深</button>
          <button type="button" class="swi-filter-pill" data-filter="uncompiled">待编译</button>
        </div>
        <div id="swi-cards-list" class="swi-cards-list"></div>
      </div>
    </div>

    <!-- TAB 3: Model & API -->
    <div class="swi-pane" data-pane="model" style="display:none;">
      <div class="swi-group">
        <div class="swi-group-title">名片编译模型（可选）</div>
        <div class="swi-row-desc">仅供手动编译名片使用，不参与聊天匹配或诊断。</div>
        <div class="swi-stack-field">
          <label for="swi-model">模型名称（自由输入，或点右侧一键拉取）</label>
          <div class="swi-input-bar">
            <input type="text" id="swi-model" class="text_pole" placeholder="例如：deepseek-chat / gemini-2.5-flash" autocomplete="off" />
            <div id="swi-fetch-models" class="menu_button menu_button_icon swi-fit-btn">
              <i class="fa-solid fa-cloud-arrow-down"></i>
              <span>拉取模型</span>
            </div>
          </div>
        </div>
        <div id="swi-model-select-wrap" class="swi-stack-field" style="display:none;">
          <label for="swi-model-select">已拉取模型（点选即生效）</label>
          <select id="swi-model-select" class="text_pole"></select>
        </div>
      </div>

      <div class="swi-group">
        <div class="swi-group-title">接口与推理选项</div>
        <div class="swi-row swi-row-check">
          <div class="swi-row-info">
            <div class="swi-row-label">复用酒馆当前主连接 API（0 跨域，推荐）</div>
            <div class="swi-row-desc">通过酒馆内置接口复用当前主连接地址和密钥；取消后可填独立 API</div>
          </div>
          <label class="checkbox_label margin0"><input type="checkbox" id="swi-use-main-api" /></label>
        </div>

        <div id="swi-custom-api-box" class="swi-subpanel" style="display:none;">
          <div class="swi-stack-field">
            <label for="swi-api-url">自定义 API 地址（OpenAI 兼容，含 /v1）</label>
            <input type="text" id="swi-api-url" class="text_pole" placeholder="https://api.openai.com/v1" autocomplete="off" />
          </div>
          <div class="swi-stack-field">
            <label for="swi-api-key">自定义 API Key</label>
            <div class="swi-input-bar">
              <input type="password" id="swi-api-key" class="text_pole" placeholder="sk-..." autocomplete="new-password" />
              <div id="swi-toggle-key-vis" class="menu_button menu_button_icon swi-fit-btn" title="显示/隐藏 Key">
                <i class="fa-solid fa-eye"></i>
              </div>
            </div>
          </div>
        </div>

        <div class="swi-row swi-row-check">
          <div class="swi-row-info">
            <div class="swi-row-label">关闭小模型深度思考</div>
            <div class="swi-row-desc">避免思考链拖慢耗时或耗尽 Token（推荐开启）</div>
          </div>
          <label class="checkbox_label margin0"><input type="checkbox" id="swi-disable-thinking" /></label>
        </div>
      </div>

    </div>

    <!-- TAB 4: Diagnostics -->
    <div class="swi-pane" data-pane="diag" style="display:none;">
      <div class="swi-diag-toolbar">
        <div id="swi-test-recall-btn" class="menu_button menu_button_icon swi-btn-primary">
          <i class="fa-solid fa-play"></i>
          <span>测试当前聊天热度</span>
        </div>
        <div id="swi-clear-heat-btn" class="menu_button menu_button_icon swi-fit-btn" title="清空当前聊天的热度记忆与缓存">
          <i class="fa-solid fa-broom"></i>
          <span>重置热度</span>
        </div>
      </div>
      <div id="swi-diagnostics-box" class="swi-diag-area">
        <div class="swi-diag-empty">尚未触发世界书扫描。点击上方「测试当前聊天热度」或正常发消息即可查看各条目实时温度与 L2/L1/L0 景深分布。</div>
      </div>
    </div>
  </div>
</div>`;
}

// ---------- Cards, Pinning & Inline Editor Tab ----------

const CARD_SOURCE_BADGE = {
    ai: { text: 'AI名片', cls: 'swi-tag-mid' },
    manual: { text: '已编辑', cls: 'swi-tag-bright' },
    acu_meta: { text: '自带Skill', cls: 'swi-tag-mid' },
    raw: { text: '待编译', cls: 'swi-tag-muted' },
};

function renderCompileProgressUI() {
    if (!activePopupRoot) return;
    const panel = activePopupRoot.querySelector('#swi-compile-panel');
    const btn = activePopupRoot.querySelector('#swi-compile-cards-btn');
    const icon = activePopupRoot.querySelector('#swi-compile-cards-icon');
    const label = activePopupRoot.querySelector('#swi-compile-cards-label');
    const stopBtn = activePopupRoot.querySelector('#swi-stop-compile-btn');

    if (btn) btn.classList.toggle('disabled', compileState.running);
    if (stopBtn) stopBtn.style.display = compileState.running ? '' : 'none';
    if (icon) {
        icon.className = compileState.running
            ? 'fa-solid fa-spinner fa-spin'
            : 'fa-solid fa-wand-magic-sparkles';
    }
    if (label) {
        label.textContent = compileState.running
            ? `编译中 (${compileState.processed}/${compileState.total})…`
            : 'AI 编译缺失名片';
    }

    if (!panel) return;
    if (!compileState.visible) {
        panel.style.display = 'none';
        return;
    }

    panel.style.display = '';
    const hasErr = !compileState.running && compileState.failed > 0 && compileState.compiled === 0;
    panel.classList.toggle('is-err', hasErr || Boolean(compileState.lastError && !compileState.running && compileState.total === 0));

    const pct = compileState.total > 0
        ? Math.min(100, Math.round((compileState.processed / compileState.total) * 100))
        : (compileState.running ? 10 : 100);

    const titleHtml = compileState.running
        ? `<i class="fa-solid fa-spinner fa-spin"></i><span>正在编译名片 · 第 ${compileState.batchIndex}/${Math.max(1, compileState.batchTotal)} 批 (${pct}%)</span>`
        : (hasErr || (compileState.lastError && compileState.total === 0))
            ? `<i class="fa-solid fa-triangle-exclamation"></i><span>编译失败</span>`
            : compileState.aborted
                ? `<i class="fa-solid fa-circle-stop"></i><span>编译已停止</span>`
                : `<i class="fa-solid fa-circle-check"></i><span>编译完成</span>`;

    const statsText = compileState.total > 0
        ? `成功 ${compileState.compiled} · 失败 ${compileState.failed}${compileState.skipped ? ` · 跳过 ${compileState.skipped}` : ''}`
        : (compileState.skipped ? `已跳过 ${compileState.skipped} 条` : '');

    const nowHtml = compileState.running && compileState.currentTitles.length
        ? `<div class="swi-compile-now">当前批次：${escapeHtml(compileState.currentTitles.join('、'))}（模型：${escapeHtml(compileState.model)}）</div>`
        : (compileState.lastError && !compileState.running
            ? `<div class="swi-compile-now" style="color:#fde68a;">最近错误：${escapeHtml(compileState.lastError)}</div>`
            : '');

    const logsHtml = compileState.logs.length
        ? `<div class="swi-compile-log">${compileState.logs.map((l) => `<div class="swi-compile-log-line is-${l.level}">[${escapeHtml(l.ts)}] ${escapeHtml(l.text)}</div>`).join('')}</div>`
        : '';

    const closeBtnHtml = !compileState.running
        ? `<div class="menu_button menu_button_icon swi-seg-act swi-compile-dismiss" title="关闭编译进度面板"><i class="fa-solid fa-xmark"></i></div>`
        : '';

    panel.innerHTML = `
        <div class="swi-compile-head">
            <div class="swi-compile-title">${titleHtml}</div>
            <div style="display:inline-flex;align-items:center;gap:8px;">
                <span class="swi-compile-stats">${escapeHtml(statsText)}</span>
                ${closeBtnHtml}
            </div>
        </div>
        ${compileState.total > 0 ? `<div class="swi-prog-bar"><div class="swi-prog-fill" style="width:${Math.max(compileState.running ? 4 : 0, pct)}%"></div></div>` : ''}
        ${nowHtml}
        ${logsHtml}
    `;

    const logEl = panel.querySelector('.swi-compile-log');
    if (logEl) logEl.scrollTop = logEl.scrollHeight;
    panel.querySelector('.swi-compile-dismiss')?.addEventListener('click', () => {
        compileState.visible = false;
        renderCompileProgressUI();
    });
}

async function renderCardsTab() {
    if (!activePopupRoot) return;
    renderCompileProgressUI();
    const summaryEl = activePopupRoot.querySelector('#swi-cards-summary');
    const listEl = activePopupRoot.querySelector('#swi-cards-list');
    if (!listEl) return;

    try {
        const s = getSettings();
        const entries = await getSortedEntries();
        const visible = entries.filter((e) => !e.disable && !isAcuPrefixEntry(e));

        let pinnedCnt = 0, dynamicCnt = 0, uncompiledCnt = 0;
        const resolved = visible.map((entry) => {
            const roleInfo = resolveEntryRole(entry, s);
            const meta = resolveEntryCardMeta(entry, s);
            if (roleInfo.role === 'pinned') pinnedCnt++;
            else dynamicCnt++;
            if (meta.source === 'raw') uncompiledCnt++;
            return { entry, key: getEntryKey(entry), title: getEntryTitle(entry), roleInfo, meta };
        });

        if (summaryEl) {
            if (visible.length === 0) {
                summaryEl.textContent = '当前角色暂无普通世界书条目（全部为数据库透传或已禁用）。';
            } else {
                summaryEl.textContent = `共 ${visible.length} 条 · 📌 常驻全段 ${pinnedCnt} · 🔥 动态景深 ${dynamicCnt} · 待编译 ${uncompiledCnt}`;
            }
        }

        // Update filter pills active state
        activePopupRoot.querySelectorAll('#swi-cards-filters .swi-filter-pill').forEach((btn) => {
            btn.classList.toggle('is-active', btn.dataset.filter === cardsFilterMode);
        });

        const q = cardsSearchQuery.trim().toLowerCase();
        const filtered = resolved.filter((x) => {
            if (cardsFilterMode === 'pinned' && x.roleInfo.role !== 'pinned') return false;
            if (cardsFilterMode === 'dynamic' && x.roleInfo.role !== 'dynamic') return false;
            if (cardsFilterMode === 'uncompiled' && x.meta.source !== 'raw') return false;
            if (!q) return true;
            return x.title.toLowerCase().includes(q)
                || x.meta.category.toLowerCase().includes(q)
                || x.meta.card.toLowerCase().includes(q)
                || x.meta.brief.toLowerCase().includes(q);
        });

        if (filtered.length === 0) {
            listEl.innerHTML = `<div class="swi-diag-empty">${visible.length === 0 ? '暂无可显示条目。' : '当前筛选或搜索下没有匹配条目。'}</div>`;
            return;
        }

        listEl.innerHTML = '';
        for (const item of filtered) {
            const { entry, key, title, roleInfo, meta } = item;
            const isPinned = roleInfo.role === 'pinned';
            const srcBadge = CARD_SOURCE_BADGE[meta.source] || CARD_SOURCE_BADGE.raw;
            const charLen = String(entry.content || '').length;

            const cardEl = document.createElement('div');
            cardEl.className = 'swi-card-item';

            const head = document.createElement('div');
            head.className = 'swi-card-head';

            const pinBtn = document.createElement('button');
            pinBtn.type = 'button';
            pinBtn.className = 'swi-pin-btn' + (isPinned ? ' is-pinned' : '');
            const pinHint = roleInfo.manual === true
                ? '已手动钉选为常驻全段（点击切换为动态景深）'
                : roleInfo.manual === false
                    ? '已手动设为动态景深（点击钉选为常驻全段）'
                    : (isPinned ? `自动归类常驻全段 (${formatReasonLabel(roleInfo.reason)})，点击可改为动态景深` : '动态景深池条目，点击钉选为常驻全段');
            pinBtn.title = pinHint;
            pinBtn.textContent = isPinned ? '📌 常驻全段' : '🔥 动态景深';
            pinBtn.addEventListener('click', async () => {
                const pins = getPinsStore();
                pins[key] = !isPinned;
                await saveSettings();
                notifyToast('info', pins[key] ? `已钉选「${title}」为常驻全段` : `已将「${title}」放入动态景深池`);
                renderCardsTab();
            });
            head.appendChild(pinBtn);

            const metaSpan = document.createElement('span');
            metaSpan.style.display = 'inline-flex';
            metaSpan.style.alignItems = 'center';
            metaSpan.style.gap = '6px';
            metaSpan.style.flexWrap = 'wrap';
            metaSpan.innerHTML = `
                ${meta.category ? `<span class="swi-tag swi-tag-muted">${escapeHtml(meta.category)}</span>` : ''}
                <span class="swi-tag ${srcBadge.cls}">${srcBadge.text}</span>
                <span class="swi-card-title">${escapeHtml(title)}</span>
                <span class="swi-card-world">${escapeHtml(entry.world || '')} · ${charLen}字</span>
            `;
            head.appendChild(metaSpan);

            const headActs = document.createElement('div');
            headActs.className = 'swi-card-head-acts';

            const recompileBtn = document.createElement('div');
            recompileBtn.className = 'menu_button menu_button_icon swi-seg-act';
            recompileBtn.title = '用小模型重新编译该条目的分类与两级名片';
            recompileBtn.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i>';
            recompileBtn.addEventListener('click', async () => {
                if (compileState.running) {
                    notifyToast('info', '当前正在批量编译中，请等待完成或先点击停止。');
                    return;
                }
                recompileBtn.classList.add('disabled');
                recompileBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
                try {
                    const res = await compileEntriesToCards([entry], { forceAll: true });
                    if (res.ok && res.compiled > 0) {
                        notifyToast('success', `已重新编译「${title}」`);
                    } else if (!res.aborted) {
                        notifyToast('warning', `编译失败：${res.error || '请检查模型配置'}`);
                    }
                } finally {
                    recompileBtn.classList.remove('disabled');
                    recompileBtn.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i>';
                }
            });

            const editToggleBtn = document.createElement('div');
            editToggleBtn.className = 'menu_button menu_button_icon swi-seg-act';
            editToggleBtn.title = '展开手动编辑名片与常驻策略';
            editToggleBtn.innerHTML = '<i class="fa-solid fa-pen"></i>';

            headActs.appendChild(recompileBtn);
            headActs.appendChild(editToggleBtn);
            head.appendChild(headActs);

            const body = document.createElement('div');
            body.className = 'swi-card-body';
            body.innerHTML = isPinned
                ? `<div class="swi-card-kv"><span class="swi-card-k">状态</span><span class="swi-card-v">每轮锁定注入完整正文（${escapeHtml(formatReasonLabel(roleInfo.reason))}）</span></div>
                   <div class="swi-card-kv"><span class="swi-card-k">L0名片</span><span class="swi-card-v">${escapeHtml(meta.card || '(空)')}</span></div>`
                : `<div class="swi-card-kv"><span class="swi-card-k">L0名片</span><span class="swi-card-v">${escapeHtml(meta.card || '(空)')}</span></div>
                   <div class="swi-card-kv"><span class="swi-card-k">L1摘要</span><span class="swi-card-v">${escapeHtml(meta.brief || '(空)')}</span></div>`;

            const curPinMode = roleInfo.manual === true ? 'pin' : (roleInfo.manual === false ? 'dynamic' : 'auto');
            const editBox = document.createElement('div');
            editBox.className = 'swi-card-edit';
            editBox.style.display = 'none';
            editBox.innerHTML = `
                <select class="text_pole swi-ce-pin">
                    <option value="auto"${curPinMode === 'auto' ? ' selected' : ''}>常驻策略：按分类/关键词自动判定</option>
                    <option value="pin"${curPinMode === 'pin' ? ' selected' : ''}>常驻策略：手动锁定 📌 常驻全段</option>
                    <option value="dynamic"${curPinMode === 'dynamic' ? ' selected' : ''}>常驻策略：手动放入 🔥 动态景深池</option>
                </select>
                <input type="text" class="text_pole swi-ce-cat" placeholder="分类（如 世界观 / 规则 / 地点 / 人物 / 势力 / 物品）" value="${escapeHtml(meta.category)}" />
                <textarea class="text_pole swi-ce-card" rows="2" placeholder="L0 远景名片（35~50字一句话印象）">${escapeHtml(meta.card)}</textarea>
                <textarea class="text_pole swi-ce-brief" rows="3" placeholder="L1 中景精华摘要（110~160字核心要点）">${escapeHtml(meta.brief)}</textarea>
                <div class="swi-input-bar" style="justify-content:flex-end;">
                    <div class="menu_button menu_button_icon swi-btn-primary swi-ce-save">
                        <i class="fa-solid fa-floppy-disk"></i><span>保存条目</span>
                    </div>
                </div>
            `;

            editToggleBtn.addEventListener('click', () => {
                editBox.style.display = editBox.style.display === 'none' ? '' : 'none';
            });

            editBox.querySelector('.swi-ce-save')?.addEventListener('click', async () => {
                const cards = getCardsStore();
                const pins = getPinsStore();
                const pinChoice = editBox.querySelector('.swi-ce-pin').value;
                if (pinChoice === 'pin') pins[key] = true;
                else if (pinChoice === 'dynamic') pins[key] = false;
                else delete pins[key];

                cards[key] = {
                    hash: getEntryContentHash(entry),
                    category: editBox.querySelector('.swi-ce-cat').value.trim().slice(0, 12),
                    card: editBox.querySelector('.swi-ce-card').value.trim().slice(0, 160),
                    brief: editBox.querySelector('.swi-ce-brief').value.trim().slice(0, 360),
                    source: 'manual',
                    updatedAt: Date.now(),
                };
                await saveSettings();
                notifyToast('success', `已保存「${title}」`);
                renderCardsTab();
            });

            cardEl.appendChild(head);
            cardEl.appendChild(body);
            cardEl.appendChild(editBox);
            listEl.appendChild(cardEl);
        }
    } catch (err) {
        listEl.innerHTML = `<div class="swi-diag-empty">加载条目失败：${escapeHtml(err?.message || err)}</div>`;
    }
}

function switchModalTab(tabName) {
    activeTab = tabName || 'strategy';
    if (!activePopupRoot) return;
    activePopupRoot.querySelectorAll('.swi-segbar__btn').forEach((el) => {
        const isCur = el.dataset.tab === activeTab;
        el.classList.toggle('is-active', isCur);
        el.setAttribute('aria-selected', isCur ? 'true' : 'false');
    });
    activePopupRoot.querySelectorAll('.swi-pane').forEach((el) => {
        el.style.display = el.dataset.pane === activeTab ? '' : 'none';
    });
    if (activeTab === 'cards') renderCardsTab();
}

function syncPopupFromSettings() {
    if (!activePopupRoot) return;
    const root = activePopupRoot;
    const s = getSettings();
    const eff = resolveEffectiveMode();

    const setVal = (sel, val) => {
        const el = root.querySelector(sel);
        if (el && document.activeElement !== el) el.value = val;
    };
    const setChecked = (sel, checked) => {
        const el = root.querySelector(sel);
        if (el) el.checked = Boolean(checked);
    };

    setVal('#swi-char-override', eff.override || 'inherit');
    const charNameEl = root.querySelector('#swi-cur-char-name');
    if (charNameEl) charNameEl.textContent = getCurrentCharName();
    const charSel = root.querySelector('#swi-char-override');
    if (charSel) charSel.disabled = !eff.charKey;

    setChecked('#swi-use-db-context', s.useDatabaseContext !== false);
    setVal('#swi-pinned-categories', s.pinnedCategories ?? DEFAULT_PINNED_CATEGORIES);
    setVal('#swi-pinned-keywords', s.pinnedKeywords ?? DEFAULT_PINNED_KEYWORDS);
    setChecked('#swi-inherit-legacy-const', s.inheritLegacyConstant === true);

    setVal('#swi-max-l2', String(s.maxL2 ?? 6));
    setVal('#swi-max-l1', String(s.maxL1 ?? 5));
    setVal('#swi-max-l0', String(s.maxL0 ?? 35));
    setVal('#swi-l2-threshold', String(s.l2Threshold ?? 70));
    setVal('#swi-l1-threshold', String(s.l1Threshold ?? 30));
    setVal('#swi-heat-decay', String(s.heatDecay ?? 0.65));
    setVal('#swi-context-depth', String(s.contextDepth ?? 4));
    const auxPos = s.auxPosition || 'wi_after';
    setVal('#swi-aux-pos', auxPos);
    setVal('#swi-aux-anchor-title', s.auxAnchorTitle || '');
    setVal('#swi-aux-custom-wi-pos', String(s.auxCustomWiPos ?? WI_POS.after));
    setVal('#swi-aux-order', String(s.auxOrder ?? 999));
    setVal('#swi-aux-order-simple', String(s.auxOrder ?? 999));
    setVal('#swi-aux-depth', String(s.auxDepth ?? 4));
    setVal('#swi-aux-role', String(s.auxRole ?? 0));

    const anchorBox = root.querySelector('#swi-aux-anchor-box');
    const customWiBox = root.querySelector('#swi-aux-custom-wi-box');
    const orderOnlyWrap = root.querySelector('#swi-aux-order-only-wrap');
    const depthWrap = root.querySelector('#swi-aux-depth-wrap');
    if (anchorBox) anchorBox.style.display = (auxPos === 'after_entry') ? '' : 'none';
    if (customWiBox) customWiBox.style.display = (auxPos === 'custom_wi') ? '' : 'none';
    if (orderOnlyWrap) orderOnlyWrap.style.display = (auxPos === 'wi_after' || auxPos === 'wi_before') ? '' : 'none';
    const needsDepth = auxPos === 'depth' || (auxPos === 'custom_wi' && Number(s.auxCustomWiPos) === WI_POS.atDepth);
    if (depthWrap) depthWrap.style.display = needsDepth ? '' : 'none';
    if (auxPos === 'after_entry') populateAnchorEntryDropdown();

    setVal('#swi-l1-chars', String(s.l1BriefChars ?? 160));
    setVal('#swi-l0-chars', String(s.l0CardChars ?? 48));
    setVal('#swi-l0-header', s.l0Header ?? DEFAULT_L0_HEADER);

    setChecked('#swi-acu-protect', s.acuProtect);
    setVal('#swi-acu-prefixes', s.acuProtectPrefixes ?? DEFAULT_ACU_PREFIXES);

    setChecked('#swi-use-main-api', s.useMainApi);
    setChecked('#swi-disable-thinking', s.disableThinking !== false);
    const customBox = root.querySelector('#swi-custom-api-box');
    if (customBox) customBox.style.display = s.useMainApi ? 'none' : '';

    setVal('#swi-api-url', s.apiUrl || '');
    setVal('#swi-api-key', s.apiKey || '');
    setVal('#swi-model', s.model || '');
    if (cachedFetchedModels.length > 0) populateModelDropdown(cachedFetchedModels);
    renderPopupDiagnostics();
}

function populateModelDropdown(models) {
    if (!activePopupRoot) return;
    const wrap = activePopupRoot.querySelector('#swi-model-select-wrap');
    const sel = activePopupRoot.querySelector('#swi-model-select');
    if (!wrap || !sel) return;
    const s = getSettings();
    sel.innerHTML = `<option value="">-- 从已拉取的 ${models.length} 个模型中选择 --</option>` +
        models.map((m) => `<option value="${escapeHtml(m)}"${m === s.model ? ' selected' : ''}>${escapeHtml(m)}</option>`).join('');
    wrap.style.display = '';
}

async function populateAnchorEntryDropdown() {
    if (!activePopupRoot) return;
    const sel = activePopupRoot.querySelector('#swi-aux-anchor-select');
    if (!sel) return;
    try {
        const s = getSettings();
        const entries = (await getSortedEntries()).filter((e) => e && !e.disable && !isVirtualAuxEntry(e) && !isAcuPrefixEntry(e));
        entries.sort((a, b) => (Number(a.position) - Number(b.position)) || ((Number(a.order) || 0) - (Number(b.order) || 0)));
        const opts = ['<option value="">-- 从当前世界书选择锚点条目（或手动输入下方标题） --</option>'];
        for (const e of entries) {
            const key = getEntryKey(e);
            const title = getEntryTitle(e);
            const posText = WI_POS_LABELS[Number(e.position)] || `位置${e.position}`;
            const ord = Number.isFinite(Number(e.order)) ? Number(e.order) : 100;
            const depthTxt = Number(e.position) === WI_POS.atDepth ? ` @D${e.depth ?? 4}` : '';
            const selected = (s.auxAnchorKey && s.auxAnchorKey === key) || (!s.auxAnchorKey && s.auxAnchorTitle && title === s.auxAnchorTitle);
            opts.push(`<option value="${escapeHtml(key)}" data-title="${escapeHtml(title)}"${selected ? ' selected' : ''}>${escapeHtml(title)}（${escapeHtml(posText + depthTxt)} · 顺序 ${ord}）</option>`);
        }
        sel.innerHTML = opts.join('');
    } catch {
        sel.innerHTML = '<option value="">-- 读取世界书失败，可直接手动输入下方标题 --</option>';
    }
}

function renderPopupDiagnostics() {
    if (!activePopupRoot) return;
    const box = activePopupRoot.querySelector('#swi-diagnostics-box');
    if (!box) return;

    if (!lastDiagnostics) {
        box.innerHTML = '<div class="swi-diag-empty">尚未触发世界书扫描。点击上方「测试当前聊天热度」或正常发消息即可查看各条目实时温度与 L2/L1/L0 景深分布。</div>';
        return;
    }

    const d = lastDiagnostics;
    const items = Array.isArray(d.radarItems) ? d.radarItems : [];
    const baseFixed = (d.pinnedCount ?? 0) + (d.acuCount ?? 0);

    const summary = !d.active
        ? `老模式（ST 原生） · 共注入 ${d.totalActivated} 条 · ${d.timestamp}`
        : `${d.testMode ? '[测试] ' : ''}${MODE_LABELS[d.mode] || d.mode}`
            + ` · ${d.elapsedMs}ms · ${d.timestamp}`;

    const extras = [];
    if (d.active) extras.push(`常驻全段 ${d.pinnedCount ?? 0} · 数据库透传 ${d.acuCount ?? 0} · 动态池 ${d.dynamicCount ?? 0}`);
    if (d.auxPlacementLabel) extras.push(`L1/L0 位置: ${d.auxPlacementLabel}`);
    if (d.dbState) extras.push(`库状态联动 ${d.dbState.length} 字`);
    if (d.graph) extras.push(`图谱 ${d.graph.edgeCount ?? 0} 边`);

    let html = `<div class="swi-kpi-grid">
        <div class="swi-kpi is-bright"><div class="swi-kpi__v">${d.l2Count ?? 0}</div><div class="swi-kpi__k">L2 全文</div></div>
        <div class="swi-kpi"><div class="swi-kpi__v">${d.l1Count ?? 0}</div><div class="swi-kpi__k">L1 摘要</div></div>
        <div class="swi-kpi"><div class="swi-kpi__v">${d.l0Count ?? 0}</div><div class="swi-kpi__k">L0 远景</div></div>
        <div class="swi-kpi"><div class="swi-kpi__v">${baseFixed}</div><div class="swi-kpi__k">常驻+ACU</div></div>
    </div>`;

    html += `<div class="swi-diag-meta">${escapeHtml(summary)}${extras.length ? '<br>' + escapeHtml(extras.join(' · ')) : ''}</div>`;

    if (d.note) html += `<div class="swi-diag-empty">${escapeHtml(d.note)}</div>`;

    if (items.length === 0) {
        html += `<div class="swi-diag-empty">本轮暂无活跃或带热度的条目。</div>`;
    } else {
        html += `<div class="swi-diag-list">`;
        for (const it of items) {
            const badge = TIER_BADGES[it.tier] || TIER_BADGES.NATIVE;
            const isDynamic = it.tier === 'L2' || it.tier === 'L1' || it.tier === 'L0';
            const fillCls = it.tier === 'L2' ? 'is-l2' : (it.tier === 'L1' ? 'is-l1' : 'is-l0');
            const reasonTxt = formatReasonLabel(it.reason, it.via);
            const evidence = it.matchedKeys?.length
                ? `${it.depth ? `前 ${it.depth} 条 · ` : ''}${it.matchedKeys.join(' · ')}` : '';
            const heatHtml = isDynamic
                ? `<div class="swi-heat-meter">
                     <div class="swi-heat-bar"><div class="swi-heat-fill ${fillCls}" style="width:${Math.max(4, Math.min(100, it.heat))}%"></div></div>
                     <span class="swi-heat-deg">${it.heat}°</span>
                   </div>`
                : '';
            html += `<div class="swi-diag-row">
                <span class="swi-tag ${badge.cls}">${badge.text}</span>
                <div class="swi-diag-name" title="${escapeHtml(it.world)}">${escapeHtml(it.title)}
                    ${evidence ? `<small class="swi-evidence">${escapeHtml(evidence)}</small>` : ''}
                </div>
                ${heatHtml}
                <span class="swi-diag-reason">${escapeHtml(reasonTxt)}</span>
            </div>`;
        }
        html += `</div>`;
    }

    if (d.l1Preview) {
        html += `<details class="swi-raw"><summary>查看注入的 L1 中景精华摘要（${d.l1Count} 条 · ${d.l1Chars} 字）</summary><pre>${escapeHtml(d.l1Preview)}</pre></details>`;
    }
    if (d.l0Preview) {
        const capInfo = d.l0TotalRemaining > d.l0Count ? ` / 池内剩余 ${d.l0TotalRemaining} 条` : '';
        html += `<details class="swi-raw"><summary>查看注入的 L0 远景名片（${d.l0Count} 条${capInfo} · ${d.l0Chars} 字）</summary><pre>${escapeHtml(d.l0Preview)}</pre></details>`;
    }
    box.innerHTML = html;
}

async function handleTestRecall() {
    switchModalTab('diag');
    const box = activePopupRoot?.querySelector('#swi-diagnostics-box');
    const eff = resolveEffectiveMode();
    if (!eff.active) {
        notifyToast('info', '当前处于「原生老模式」，请先在世界书顶部勾选「智能召回」后再测试。');
        return;
    }
    if (box) box.innerHTML = '<div class="swi-diag-empty"><i class="fa-solid fa-spinner fa-spin"></i> 正在计算当前聊天的连续热度与三级景深分布…</div>';

    try {
        const sortedEntries = await getSortedEntries();
        const plan = runHeatLODPlan({ sortedEntries, testMode: true });
        notifyToast('success', `本地测试完成 · 常驻 ${plan.pinnedCount} · L2 ${plan.l2Items.length} · L1 ${plan.l1Items.length} (${plan.elapsedMs}ms)`);
    } catch (err) {
        notifyToast('error', `测试异常：${err?.message || err}`);
    }
}

function bindPopupEvents(root) {
    root.querySelector('#swi-test-recall-btn')?.addEventListener('click', () => handleTestRecall());

    root.querySelector('#swi-clear-heat-btn')?.addEventListener('click', () => {
        const chatId = getCurrentChatId() || '__default__';
        chatHeatHistory.delete(String(chatId));
        notifyToast('info', '已重置当前聊天的热度记忆与缓存。');
    });

    root.querySelectorAll('.swi-segbar__btn').forEach((el) => {
        el.addEventListener('click', () => switchModalTab(el.dataset.tab));
    });

    // Cards tab actions
    root.querySelector('#swi-cards-search')?.addEventListener('input', (e) => {
        cardsSearchQuery = String(e.target.value || '');
        renderCardsTab();
    });

    root.querySelectorAll('#swi-cards-filters .swi-filter-pill').forEach((btn) => {
        btn.addEventListener('click', () => {
            cardsFilterMode = btn.dataset.filter || 'all';
            renderCardsTab();
        });
    });

    root.querySelector('#swi-stop-compile-btn')?.addEventListener('click', () => {
        stopOngoingCompilation();
    });

    root.querySelector('#swi-compile-cards-btn')?.addEventListener('click', async () => {
        if (compileState.running) return;
        const entries = await getSortedEntries();
        const target = entries.filter((e) => !e.disable && !isVirtualAuxEntry(e) && !isAcuPrefixEntry(e));
        const res = await compileEntriesToCards(target, { forceAll: false });
        if (res.aborted) {
            notifyToast('info', `已停止编译：已保存 ${res.compiled} 条`);
        } else if (res.ok) {
            notifyToast('success', `编译完成：新编译 ${res.compiled} 条，跳过已缓存 ${res.skipped} 条`);
        } else {
            notifyToast('warning', `编译异常：${res.error || '请检查模型配置'}（成功 ${res.compiled} 条）`);
        }
    });

    root.querySelector('#swi-export-cards-btn')?.addEventListener('click', () => {
        const payload = { version: 3, cards: getCardsStore(), pins: getPinsStore() };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `smart-worldinfo-cards-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });

    const importFileInput = root.querySelector('#swi-import-cards-file');
    root.querySelector('#swi-import-cards-btn')?.addEventListener('click', () => importFileInput?.click());
    importFileInput?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
            const parsed = JSON.parse(await file.text());
            if (!parsed || typeof parsed !== 'object') throw new Error('无效的 JSON 对象');
            const store = getCardsStore();
            const pins = getPinsStore();
            const incomingCards = (parsed.cards && typeof parsed.cards === 'object') ? parsed.cards : parsed;
            let count = 0;
            for (const [k, v] of Object.entries(incomingCards)) {
                if (v && typeof v === 'object' && v.card) {
                    store[k] = v;
                    count++;
                }
            }
            let pinCount = 0;
            if (parsed.pins && typeof parsed.pins === 'object') {
                for (const [k, v] of Object.entries(parsed.pins)) {
                    if (typeof v === 'boolean') {
                        pins[k] = v;
                        pinCount++;
                    }
                }
            }
            await saveSettings();
            notifyToast('success', `已导入 ${count} 条名片${pinCount ? `与 ${pinCount} 条钉选` : ''}`);
            renderCardsTab();
        } catch (err) {
            notifyToast('error', `导入失败：${err?.message || err}`);
        } finally {
            importFileInput.value = '';
        }
    });

    root.querySelector('#swi-clear-cards-btn')?.addEventListener('click', async () => {
        extension_settings[CARDS_KEY] = {};
        await saveSettings();
        notifyToast('info', '已清空名片缓存（手动钉选 📌 已保留）');
        renderCardsTab();
    });

    // Strategy & manual card compiler
    root.querySelector('#swi-char-override')?.addEventListener('change', (e) => {
        const s = getSettings();
        const charKey = getCurrentCharKey();
        if (!charKey) return;
        const val = e.target.value;
        if (val === 'inherit') delete s.characterOverrides[charKey];
        else s.characterOverrides[charKey] = val;
        saveSettingsDebounced();
        syncAllSurfaces();
    });

    const bindCheck = (sel, key, resync = false) => {
        root.querySelector(sel)?.addEventListener('change', (e) => {
            getSettings()[key] = Boolean(e.target.checked);
            saveSettingsDebounced();
            if (resync) syncAllSurfaces();
        });
    };

    bindCheck('#swi-use-db-context', 'useDatabaseContext');
    bindCheck('#swi-inherit-legacy-const', 'inheritLegacyConstant');
    bindCheck('#swi-use-main-api', 'useMainApi', true);
    bindCheck('#swi-disable-thinking', 'disableThinking');
    bindCheck('#swi-acu-protect', 'acuProtect');

    root.querySelector('#swi-aux-pos')?.addEventListener('change', (e) => {
        getSettings().auxPosition = e.target.value;
        saveSettingsDebounced();
        syncPopupFromSettings();
    });

    root.querySelector('#swi-aux-anchor-select')?.addEventListener('change', (e) => {
        const s = getSettings();
        const opt = e.target.selectedOptions?.[0];
        const key = String(e.target.value || '');
        const title = String(opt?.dataset?.title || '');
        s.auxAnchorKey = key;
        if (title) {
            s.auxAnchorTitle = title;
            const inp = root.querySelector('#swi-aux-anchor-title');
            if (inp) inp.value = title;
        }
        saveSettingsDebounced();
    });

    root.querySelector('#swi-aux-anchor-title')?.addEventListener('input', (e) => {
        const s = getSettings();
        s.auxAnchorTitle = String(e.target.value || '').trim();
        s.auxAnchorKey = '';
        saveSettingsDebounced();
    });

    root.querySelector('#swi-aux-custom-wi-pos')?.addEventListener('change', (e) => {
        getSettings().auxCustomWiPos = Number(e.target.value);
        saveSettingsDebounced();
        syncPopupFromSettings();
    });

    root.querySelector('#swi-aux-role')?.addEventListener('change', (e) => {
        getSettings().auxRole = Number(e.target.value);
        saveSettingsDebounced();
    });

    const syncOrderVal = (rawVal) => {
        const n = parseInt(rawVal, 10);
        const safe = Number.isFinite(n) ? Math.max(0, Math.min(9999, n)) : 999;
        getSettings().auxOrder = safe;
        const a = root.querySelector('#swi-aux-order');
        const b = root.querySelector('#swi-aux-order-simple');
        if (a && document.activeElement !== a) a.value = String(safe);
        if (b && document.activeElement !== b) b.value = String(safe);
        saveSettingsDebounced();
    };
    root.querySelector('#swi-aux-order')?.addEventListener('input', (e) => syncOrderVal(e.target.value));
    root.querySelector('#swi-aux-order-simple')?.addEventListener('input', (e) => syncOrderVal(e.target.value));

    const bindInput = (sel, key, transform = (v) => v, resync = false) => {
        root.querySelector(sel)?.addEventListener('input', (e) => {
            getSettings()[key] = transform(e.target.value);
            saveSettingsDebounced();
            if (resync) syncAllSurfaces();
        });
    };

    bindInput('#swi-pinned-categories', 'pinnedCategories', (v) => String(v));
    bindInput('#swi-pinned-keywords', 'pinnedKeywords', (v) => String(v));
    bindInput('#swi-max-l2', 'maxL2', (v) => Math.max(0, Math.min(30, parseInt(v, 10) || 0)));
    bindInput('#swi-max-l1', 'maxL1', (v) => Math.max(0, Math.min(20, parseInt(v, 10) || 0)));
    bindInput('#swi-max-l0', 'maxL0', (v) => Math.max(0, Math.min(200, parseInt(v, 10) || 0)));
    bindInput('#swi-l2-threshold', 'l2Threshold', (v) => Math.max(40, Math.min(95, parseInt(v, 10) || 70)));
    bindInput('#swi-l1-threshold', 'l1Threshold', (v) => Math.max(5, Math.min(85, parseInt(v, 10) || 30)));
    bindInput('#swi-heat-decay', 'heatDecay', (v) => {
        const n = parseFloat(v);
        return Number.isFinite(n) ? Math.max(0.2, Math.min(0.92, n)) : 0.65;
    });
    bindInput('#swi-context-depth', 'contextDepth', (v) => Math.max(1, Math.min(12, parseInt(v, 10) || 4)));
    bindInput('#swi-aux-depth', 'auxDepth', (v) => {
        const n = parseInt(v, 10);
        return Number.isFinite(n) ? Math.max(0, Math.min(20, n)) : 4;
    });
    bindInput('#swi-l1-chars', 'l1BriefChars', (v) => Math.max(80, Math.min(300, parseInt(v, 10) || 160)));
    bindInput('#swi-l0-chars', 'l0CardChars', (v) => Math.max(12, Math.min(160, parseInt(v, 10) || 48)));
    bindInput('#swi-l0-header', 'l0Header', (v) => String(v));
    bindInput('#swi-acu-prefixes', 'acuProtectPrefixes', (v) => String(v));

    bindInput('#swi-api-url', 'apiUrl', (v) => String(v).trim());
    bindInput('#swi-api-key', 'apiKey', (v) => String(v).trim());
    bindInput('#swi-model', 'model', (v) => String(v).trim(), true);

    root.querySelector('#swi-toggle-key-vis')?.addEventListener('click', () => {
        const inp = root.querySelector('#swi-api-key');
        if (inp) inp.type = inp.type === 'password' ? 'text' : 'password';
    });

    root.querySelector('#swi-fetch-models')?.addEventListener('click', async () => {
        const btn = root.querySelector('#swi-fetch-models');
        if (btn) btn.classList.add('disabled');
        try {
            const res = await fetchAvailableModels(getSettings());
            if (!res.ok || !res.models.length) {
                notifyToast('warning', res.error || '未能拉取到模型，请检查连接配置或手填模型名。');
                return;
            }
            cachedFetchedModels = res.models;
            populateModelDropdown(res.models);
            notifyToast('success', `成功拉取 ${res.models.length} 个模型`);
        } finally {
            if (btn) btn.classList.remove('disabled');
        }
    });

    root.querySelector('#swi-model-select')?.addEventListener('change', (e) => {
        const val = e.target.value;
        if (!val) return;
        getSettings().model = val;
        const inp = root.querySelector('#swi-model');
        if (inp) inp.value = val;
        saveSettingsDebounced();
        syncAllSurfaces();
    });
}

async function openSmartWIModal(initialTab = 'strategy') {
    if (activePopup && activePopupRoot) {
        switchModalTab(initialTab);
        syncPopupFromSettings();
        return;
    }

    const wrapper = document.createElement('div');
    wrapper.innerHTML = buildPopupHtml().trim();
    const contentEl = wrapper.firstElementChild;

    activePopupRoot = contentEl;
    bindPopupEvents(contentEl);
    switchModalTab(initialTab);
    syncPopupFromSettings();

    const popup = new Popup(contentEl, POPUP_TYPE.DISPLAY, '', {
        wide: true,
        large: true,
        leftAlign: true,
        allowVerticalScrolling: true,
        onClose: () => {
            activePopup = null;
            activePopupRoot = null;
        },
    });
    activePopup = popup;
    popup.show();
}

function syncAllSurfaces() {
    syncWorldInfoStrip();
    syncPopupFromSettings();
}

// ============================================================================
// Extension Bootstrap
// ============================================================================

function initExtension() {
    mountWorldInfoStrip();
    syncAllSurfaces();

    eventSource.on(event_types.WORLDINFO_SCAN_DONE, onWorldInfoScanDone);
    eventSource.on(event_types.APP_READY, () => {
        mountWorldInfoStrip();
        syncAllSurfaces();
    });
    eventSource.on(event_types.CHAT_CHANGED, () => {
        pendingScan = null;
        lastDiagnostics = null;
        syncAllSurfaces();
        if (activePopupRoot && activeTab === 'cards') renderCardsTab();
    });
    if (event_types.SETTINGS_LOADED_AFTER) {
        eventSource.on(event_types.SETTINGS_LOADED_AFTER, () => {
            mountWorldInfoStrip();
            syncAllSurfaces();
        });
    }
}

jQuery(() => {
    initExtension();
});
