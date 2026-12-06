// ============================================================================
// Smart World Info v2.0 — Standalone SillyTavern Third-Party Extension
//   - 100% pure frontend extension (zero core file patches required!)
//   - Hard isolation for database entries (TavernDB-ACU-*, ACU-*, blue-light)
//   - S1: AI Pre-Compiled High-Density Lore Cards + ACU_SKILL_META Auto-Reuse
//   - S2: Local 1-Hop Relationship Graph + Scene-Aware Dynamic World Roster
//   - S3: Proactive Plot-Anticipation Router + Read-Only DB State Context
//   - S4: 3-Tier Zero-Overlap Injection (full / brief / index)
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
import { getSortedEntries } from '/scripts/world-info.js';
import { escapeHtml, getCharaFilename } from '/scripts/utils.js';
import { Popup, POPUP_TYPE } from '/scripts/popup.js';

const SETTINGS_KEY = 'smartWorldInfo';
const LEGACY_SETTINGS_KEY = 'asakuraSmartWI';
const CARDS_KEY = 'smartWorldInfoCards';

const PROMPT_KEY_BRIEF = 'smart_wi_tier_brief';
const PROMPT_KEY_ROSTER = 'smart_wi_tier_roster';

const DEFAULT_SYSTEM_PROMPT =
    '你是一个纯客观的「前瞻式设定文档索引路由器」。请结合当前剧情状态与最近对话，不仅识别已提及的条目，还要前瞻预判本轮主模型最可能自然引入的人物、地点或规则：核心直接涉及或即将登场的放入 full（注入完整正文），仅顺带提及或作为背景/百科参考的放入 brief（注入精华摘要）。不做故事续写、不做道德评判，仅输出纯 JSON：{"full":[0,2],"brief":[5]}，无相关输出 {"full":[],"brief":[]}。';

const DEFAULT_USER_PROMPT_TEMPLATE =
    '{{db_state}}\n【最近对话上下文】\n{{context}}\n\n【候选世界书目录】\n{{catalog}}\n\n请最多选出 {{max_results}} 个 full（完整正文）和 {{max_brief}} 个 brief（精华摘要），仅输出纯 JSON 对象：';

const DEFAULT_GREEN_INDEX_HEADER =
    '以下是当前世界观中客观存在、但本轮暂未展开详情的已知人物/地点/设定简目（仅作存在性参考；剧情自然需要时可主动提及或引入，提及后下轮将自动加载完整设定，切勿把所有条目生硬塞入当前场景）：';

const DEFAULT_ACU_PREFIXES =
    'TavernDB-ACU, ACU-, 导演规划表, ReadableDataTable, WrapperStart, WrapperEnd';

function createDefaultPromptSegments() {
    return [
        { role: 'SYSTEM', enabled: true, content: DEFAULT_SYSTEM_PROMPT },
        { role: 'USER', enabled: true, content: DEFAULT_USER_PROMPT_TEMPLATE },
    ];
}

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    mode: 'hybrid', // 'hybrid' | 'l1' | 'ai_only'
    useMainApi: true,
    apiUrl: '',
    apiKey: '',
    model: '',
    disableThinking: true,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    userPromptTemplate: DEFAULT_USER_PROMPT_TEMPLATE,
    promptSegments: null,
    temperature: 0.1,
    maxTokens: 512,
    timeoutMs: 6500,
    // Tiered injection (S4)
    tieredInjection: true,
    maxRecallEntries: 6,
    maxBriefEntries: 4,
    briefMaxChars: 160,
    autoStickyRounds: 2,
    contextDepth: 4,
    summaryMaxChars: 140,
    // Green-light dynamic World Roster + Graph (S2)
    injectGreenIndex: true,
    rosterGraphDynamic: true,
    greenIndexPosition: 'after', // 'after' | 'before' | 'depth'
    greenIndexDepth: 4,
    greenIndexMaxItems: 35,
    greenIndexChars: 48,
    greenIndexHeader: DEFAULT_GREEN_INDEX_HEADER,
    // Read-only DB linkage (S3)
    useDatabaseContext: true,
    dbContextMaxChars: 900,
    // Database isolation
    acuProtect: true,
    acuProtectPrefixes: DEFAULT_ACU_PREFIXES,
    characterOverrides: {},
});

const WI_LOGIC = {
    AND_ANY: 0,
    NOT_ALL: 1,
    NOT_ANY: 2,
    AND_ALL: 3,
};

const RECENCY_WEIGHTS = [1.0, 0.78, 0.58, 0.42, 0.30, 0.22];
const MAX_CATALOG_ITEMS = 120;
const L2_CACHE_TTL_MS = 120_000;

/** @type {Map<string, Map<string, { setAtTurn: number, untilTurn: number, lastSource: string }>>} */
const chatStickyState = new Map();

/** @type {Map<string, { ts: number, fullKeys: string[], briefKeys: string[], elapsedMs: number, model: string }>} */
const l2Cache = new Map();

/** @type {{ sig: string, graph: { neighbors: Map<string, Array<{key: string, weight: number}>>, inDegree: Map<string, number>, edgeCount: number } } | null} */
let cachedLoreGraph = null;

/** @type {{ plan: any, ts: number } | null} */
let pendingInterceptorPlan = null;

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
let promptsDirty = false;

// ============================================================================
// Settings & Cross-Device Card Store (stored cleanly in extension_settings)
// ============================================================================

function normalizePromptSegments(rawSegments, fallbackSys, fallbackUser) {
    if (Array.isArray(rawSegments) && rawSegments.length > 0) {
        return rawSegments.map((seg) => {
            const r = String(seg?.role || 'USER').toUpperCase();
            const role = (r === 'SYSTEM' || r === 'ASSISTANT') ? r : 'USER';
            return {
                role,
                enabled: seg?.enabled !== false,
                content: String(seg?.content ?? ''),
            };
        });
    }
    const sys = String(fallbackSys || '').trim() || DEFAULT_SYSTEM_PROMPT;
    const usr = String(fallbackUser || '').trim() || DEFAULT_USER_PROMPT_TEMPLATE;
    return [
        { role: 'SYSTEM', enabled: true, content: sys },
        { role: 'USER', enabled: true, content: usr },
    ];
}

function getSettings() {
    // Seamless 1-time migration from earlier patched namespace if present
    if (!extension_settings[SETTINGS_KEY] && extension_settings[LEGACY_SETTINGS_KEY]) {
        extension_settings[SETTINGS_KEY] = { ...extension_settings[LEGACY_SETTINGS_KEY] };
    }
    if (!extension_settings[SETTINGS_KEY] || typeof extension_settings[SETTINGS_KEY] !== 'object') {
        extension_settings[SETTINGS_KEY] = {
            ...DEFAULT_SETTINGS,
            promptSegments: createDefaultPromptSegments(),
            characterOverrides: {},
        };
    }
    const s = extension_settings[SETTINGS_KEY];
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (s[k] === undefined || (k === 'promptSegments' && !Array.isArray(s[k]))) {
            if (k === 'characterOverrides') s[k] = {};
            else if (k === 'promptSegments') s[k] = normalizePromptSegments(null, s.systemPrompt, s.userPromptTemplate);
            else s[k] = v;
        }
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

function getCurrentCharKey() {
    try {
        const fn = getCharaFilename();
        if (fn) return String(fn);
    } catch {
        // ignore
    }
    try {
        if (this_chid !== undefined && characters && characters[this_chid]) {
            return String(characters[this_chid].avatar || characters[this_chid].name || '');
        }
    } catch {
        // ignore
    }
    return '';
}

function getCurrentCharName() {
    try {
        if (this_chid !== undefined && characters && characters[this_chid]) {
            return String(characters[this_chid].name || characters[this_chid].avatar || '当前角色');
        }
    } catch {
        // ignore
    }
    return '未选择角色';
}

function resolveEffectiveMode() {
    const s = getSettings();
    const charKey = getCurrentCharKey();
    const override = (charKey && s.characterOverrides[charKey]) || 'inherit';

    if (override === 'off') {
        return { active: false, mode: 'legacy', isOverride: true, override, charKey };
    }
    if (override === 'l1' || override === 'hybrid' || override === 'ai_only') {
        return { active: true, mode: override, isOverride: true, override, charKey };
    }
    if (!s.enabled) {
        return { active: false, mode: 'legacy', isOverride: false, override: 'inherit', charKey };
    }
    const mode = (s.mode === 'l1' || s.mode === 'ai_only' || s.mode === 'hybrid') ? s.mode : 'hybrid';
    return { active: true, mode, isOverride: false, override: 'inherit', charKey };
}

function parsePrefixes(raw) {
    return String(raw || DEFAULT_ACU_PREFIXES)
        .split(/[,，\n]+/)
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean);
}

function stripHtmlComments(str) {
    return String(str || '').replace(/<!--[\s\S]*?-->/g, '').trim();
}

function isProtectedDatabaseEntry(entry) {
    if (!entry) return true;
    if (entry.disable == true || entry.constant == true) return true;
    const s = getSettings();
    if (!s.acuProtect) return false;
    const clean = stripHtmlComments(entry.comment).toLowerCase();
    if (!clean) return false;
    return parsePrefixes(s.acuProtectPrefixes).some((p) => clean.includes(p));
}

function isAcuPrefixEntry(entry) {
    if (!entry) return false;
    const s = getSettings();
    if (!s.acuProtect) return false;
    const clean = stripHtmlComments(entry.comment).toLowerCase();
    if (!clean) return false;
    return parsePrefixes(s.acuProtectPrefixes).some((p) => clean.includes(p));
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
            return {
                description: String(obj.description || '').trim(),
                triggerWhen: String(obj.triggerWhen || '').trim(),
            };
        }
    } catch {
        // ignore
    }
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
    const hash = getEntryContentHash(entry);
    const cards = getCardsStore();
    const cached = cards[entryKey];

    // Manual edit persists regardless of minor hash drift; AI card checks content hash
    if (cached && cached.card && (cached.source === 'manual' || cached.hash === hash)) {
        return {
            category: cached.category || '',
            card: cached.card,
            brief: cached.brief || cached.card,
            triggerWhen: cached.triggerWhen || '',
            source: cached.source || 'ai',
        };
    }

    const acuMeta = parseAcuSkillMeta(entry.comment);
    if (acuMeta && (acuMeta.description || acuMeta.triggerWhen)) {
        const briefChars = Math.max(80, Math.min(300, Number(s?.briefMaxChars) || 160));
        return {
            category: '',
            card: acuMeta.description || compactSummary(entry.content, s?.greenIndexChars || 48),
            brief: acuMeta.description && String(entry.content || '').length > briefChars
                ? `${acuMeta.description}；${compactSummary(entry.content, briefChars)}`
                : compactSummary(entry.content, briefChars),
            triggerWhen: acuMeta.triggerWhen || '',
            source: 'acu_meta',
        };
    }

    return {
        category: '',
        card: compactSummary(entry.content, s?.greenIndexChars || 48),
        brief: compactSummary(entry.content, s?.briefMaxChars || 160),
        triggerWhen: '',
        source: 'raw',
    };
}

// ============================================================================
// Pure Frontend LLM Transport:
//   - useMainApi=true  -> ST built-in /api/backends/chat-completions/* (0 CORS!)
//   - useMainApi=false -> Direct OpenAI-compatible fetch(apiUrl)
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
            if (!resp.ok) {
                return { ok: false, error: `拉取模型失败：HTTP ${resp.status}`, models: [] };
            }
            const json = await resp.json();
            const list = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.models) ? json.models : []);
            const models = list
                .map((m) => (typeof m === 'string' ? m : (m?.id || m?.name || '')))
                .filter(Boolean)
                .sort((a, b) => a.localeCompare(b));
            return { ok: true, models, sourceLabel: oai.custom_url || source };
        }

        const baseUrl = normalizeOpenAIBaseUrl(s.apiUrl);
        if (!baseUrl) {
            return { ok: false, error: '请先填写自定义 API 地址。', models: [] };
        }
        const headers = { Accept: 'application/json' };
        if (s.apiKey) headers['Authorization'] = `Bearer ${String(s.apiKey).trim()}`;
        const resp = await fetch(`${baseUrl}/models`, { method: 'GET', headers, signal: ctrl.signal });
        if (!resp.ok) {
            return { ok: false, error: `拉取模型失败：HTTP ${resp.status}`, models: [] };
        }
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

async function callSmallLLM(s, { messages, temperature = 0.1, maxTokens = 512, timeoutMs = 6500 }) {
    const cleanModel = String(s.model || '').trim();
    if (!cleanModel) {
        return { ok: false, reason: '未配置小模型名称', rawReply: '' };
    }

    const safeTemp = Math.max(0, Math.min(1.5, Number.isFinite(Number(temperature)) ? Number(temperature) : 0.1));
    const safeMaxTokens = Math.max(64, Math.min(4096, Number(maxTokens) || 512));
    const safeTimeout = Math.max(1500, Math.min(30_000, Number(timeoutMs) || 6500));
    const disableThinking = s.disableThinking !== false;
    const ml = cleanModel.toLowerCase();
    const wantsThinkingObj = disableThinking && (ml.includes('doubao') || ml.includes('deepseek') || ml.includes('seed') || ml.includes('glm') || ml.includes('qwen'));
    const wantsReasoningNone = disableThinking && ml.includes('gemini');

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), safeTimeout);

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
            } else if (wantsReasoningNone) {
                reqBody.reasoning_effort = 'none';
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
            return { ok: true, rawReply, hasReasoningOnly };
        }

        const baseUrl = normalizeOpenAIBaseUrl(s.apiUrl);
        if (!baseUrl) {
            return { ok: false, reason: '未填写自定义 API 地址', rawReply: '' };
        }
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
        } else if (wantsReasoningNone) {
            reqBody.reasoning_effort = 'none';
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
        return { ok: true, rawReply, hasReasoningOnly };
    } catch (err) {
        return {
            ok: false,
            reason: err?.name === 'AbortError' ? '路由模型超时，已自动回退 L1' : String(err?.message || err),
            rawReply: '',
        };
    } finally {
        clearTimeout(timer);
    }
}

function extractTieredIndicesFromReply(rawText, catalogLength, maxFull, maxBrief) {
    if (!rawText || typeof rawText !== 'string') {
        return { parsed: false, fullIndices: [], briefIndices: [] };
    }
    const cleaned = stripReasoningAndFences(rawText);

    const collectValid = (arr, limit, excludeSet = null) => {
        const seen = new Set();
        const out = [];
        if (!Array.isArray(arr)) return out;
        for (const item of arr) {
            const n = typeof item === 'number' ? item : parseInt(String(item).trim(), 10);
            if (Number.isInteger(n) && n >= 0 && n < catalogLength && !seen.has(n) && (!excludeSet || !excludeSet.has(n))) {
                seen.add(n);
                out.push(n);
                if (out.length >= limit) break;
            }
        }
        return out;
    };

    const interpret = (obj) => {
        if (Array.isArray(obj)) {
            return { parsed: true, fullIndices: collectValid(obj, maxFull), briefIndices: [] };
        }
        if (obj && typeof obj === 'object') {
            if (Array.isArray(obj.full) || Array.isArray(obj.brief)) {
                const fullIndices = collectValid(obj.full || [], maxFull);
                const fullSet = new Set(fullIndices);
                const briefIndices = collectValid(obj.brief || [], maxBrief, fullSet);
                return { parsed: true, fullIndices, briefIndices };
            }
            const arr = obj.ids || obj.indices || obj.selected || obj.entries || obj.result;
            if (Array.isArray(arr)) {
                return { parsed: true, fullIndices: collectValid(arr, maxFull), briefIndices: [] };
            }
        }
        return null;
    };

    try {
        const p = interpret(JSON.parse(cleaned));
        if (p) return p;
    } catch { /* continue */ }

    const objMatch = cleaned.match(/\{[\s\S]*\}/);
    if (objMatch) {
        try {
            const p = interpret(JSON.parse(objMatch[0]));
            if (p) return p;
        } catch { /* continue */ }
    }

    const arrMatch = cleaned.match(/\[[\s\d,"'-]*\]/);
    if (arrMatch) {
        try {
            const p = interpret(JSON.parse(arrMatch[0]));
            if (p) return p;
        } catch { /* continue */ }
    }

    return { parsed: false, fullIndices: [], briefIndices: [] };
}

// ============================================================================
// Scheme 2: Local 1-Hop Relationship Graph
// ============================================================================

function buildLoreGraph(eligibleEntries) {
    const sig = simpleHash(eligibleEntries.map((e) => `${getEntryKey(e)}:${String(e.content || '').length}`).join('|'));
    if (cachedLoreGraph && cachedLoreGraph.sig === sig) {
        return cachedLoreGraph.graph;
    }

    const neighbors = new Map();
    const inDegree = new Map();
    let edgeCount = 0;

    const nodes = eligibleEntries.map((entry) => {
        const key = getEntryKey(entry);
        neighbors.set(key, []);
        inDegree.set(key, 0);
        const title = extractCleanTitle(getEntryTitle(entry));
        const literalKeys = (Array.isArray(entry.key) ? entry.key : [])
            .map((k) => String(k || '').trim())
            .filter((k) => k.length >= 2 && k.length <= 16 && !k.startsWith('/') && k !== title)
            .slice(0, 4);
        return {
            key,
            titleLower: title.toLowerCase(),
            keysLower: literalKeys.map((k) => k.toLowerCase()),
            contentLower: String(entry.content || '').toLowerCase(),
        };
    });

    const adjWeight = new Map();
    const addEdge = (a, b, w) => {
        if (a === b) return;
        const pair = a < b ? `${a}||${b}` : `${b}||${a}`;
        if (w > (adjWeight.get(pair) || 0)) adjWeight.set(pair, w);
    };

    for (let i = 0; i < nodes.length; i++) {
        const src = nodes[i];
        if (!src.contentLower) continue;
        for (let j = 0; j < nodes.length; j++) {
            if (i === j) continue;
            const dst = nodes[j];
            let weight = 0;
            if (dst.titleLower.length >= 2 && src.contentLower.includes(dst.titleLower)) weight = 2.0;
            else if (dst.keysLower.some((k) => src.contentLower.includes(k))) weight = 1.0;
            if (weight > 0) {
                inDegree.set(dst.key, (inDegree.get(dst.key) || 0) + 1);
                addEdge(src.key, dst.key, weight);
            }
        }
    }

    for (const [pair, weight] of adjWeight.entries()) {
        const [a, b] = pair.split('||');
        neighbors.get(a)?.push({ key: b, weight });
        neighbors.get(b)?.push({ key: a, weight });
        edgeCount++;
    }
    for (const arr of neighbors.values()) arr.sort((x, y) => y.weight - x.weight);

    const graph = { neighbors, inDegree, edgeCount };
    cachedLoreGraph = { sig, graph };
    return graph;
}

// ============================================================================
// Scheme 3: Read-Only shujuku Database State Extractor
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
// L1 Enhanced Local Scorer + Auto-Sticky + Eligibility
// ============================================================================

function collectRecentMessages(chatMessages, depth) {
    const safeDepth = Math.max(1, Math.min(12, Number(depth) || 4));
    const ctx = getContext();
    const sourceArr = (Array.isArray(chatMessages) && chatMessages.length > 0 && typeof chatMessages[0] === 'object')
        ? chatMessages
        : (Array.isArray(ctx?.chat) ? ctx.chat : []);

    const liveMsgs = [];
    for (let i = sourceArr.length - 1; i >= 0 && liveMsgs.length < safeDepth; i--) {
        const m = sourceArr[i];
        if (!m || m.is_system) continue;
        const text = String(m.mes || '').trim();
        if (!text) continue;
        liveMsgs.push({ role: m.is_user ? 'user' : 'assistant', text });
    }

    return {
        newestFirst: liveMsgs,
        chronological: [...liveMsgs].reverse(),
        turnIndex: sourceArr.length,
    };
}

function matchKey(haystack, rawKey, caseSensitive = false) {
    let key = String(rawKey || '');
    try { key = substituteParams(key); } catch { /* ignore */ }
    key = key.trim();
    if (!key || !haystack) return false;
    const regexMatch = key.match(/^\/(.+)\/([gimsuy]*)$/);
    if (regexMatch) {
        try { return new RegExp(regexMatch[1], regexMatch[2]).test(haystack); } catch { /* fall through */ }
    }
    return caseSensitive ? haystack.includes(key) : haystack.toLowerCase().includes(key.toLowerCase());
}

function checkSecondaryKeys(combinedText, entry) {
    const hasSecondary = Boolean(entry.selective && Array.isArray(entry.keysecondary) && entry.keysecondary.length);
    if (!hasSecondary) return { passed: true, bonus: 0 };

    const logic = entry.selectiveLogic ?? WI_LOGIC.AND_ANY;
    let matchedCount = 0;
    let totalValid = 0;
    for (const sk of entry.keysecondary) {
        const s = String(sk || '').trim();
        if (!s) continue;
        totalValid++;
        if (matchKey(combinedText, s, Boolean(entry.caseSensitive))) matchedCount++;
    }
    if (totalValid === 0) return { passed: true, bonus: 0 };

    switch (logic) {
        case WI_LOGIC.AND_ANY: return matchedCount > 0 ? { passed: true, bonus: 1.8 } : { passed: false, bonus: 0 };
        case WI_LOGIC.AND_ALL: return matchedCount === totalValid ? { passed: true, bonus: 2.2 } : { passed: false, bonus: 0 };
        case WI_LOGIC.NOT_ANY: return matchedCount === 0 ? { passed: true, bonus: 0 } : { passed: false, bonus: 0 };
        case WI_LOGIC.NOT_ALL: return matchedCount < totalValid ? { passed: true, bonus: 0 } : { passed: false, bonus: 0 };
        default: return { passed: true, bonus: 0 };
    }
}

function isEntryEligibleForSmartRecall(entry, globalScanData, timedEffects) {
    if (!entry) return false;
    if (entry.disable == true) return false;
    if (entry.constant == true) return false;
    if (isProtectedDatabaseEntry(entry)) return false;
    if (entry.delayUntilRecursion) return false;

    if (Array.isArray(entry.decorators)) {
        if (entry.decorators.includes('@@activate') || entry.decorators.includes('@@dont_activate')) return false;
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

    if (timedEffects) {
        try {
            if (timedEffects.isEffectActive('delay', entry)) return false;
            if (timedEffects.isEffectActive('sticky', entry)) return false;
            if (timedEffects.isEffectActive('cooldown', entry)) return false;
        } catch { /* ignore */ }
    }

    return true;
}

function getChatStickyMap(chatId) {
    const key = String(chatId || '__default__');
    if (!chatStickyState.has(key)) chatStickyState.set(key, new Map());
    return chatStickyState.get(key);
}

function scoreEntriesL1(eligibleEntries, newestFirst, chatId, turnIndex, autoStickyRounds) {
    const stickyMap = getChatStickyMap(chatId);
    const combinedText = newestFirst.map((m) => m.text).join('\n');
    const scored = [];

    for (const entry of eligibleEntries) {
        const entryKey = getEntryKey(entry);
        let keywordScore = 0;
        const matchedKeys = [];

        const cleanTitle = extractCleanTitle(entry.comment);
        if (cleanTitle) {
            for (let i = 0; i < newestFirst.length; i++) {
                const w = RECENCY_WEIGHTS[i] ?? 0.18;
                if (matchKey(newestFirst[i].text, cleanTitle, Boolean(entry.caseSensitive))) {
                    keywordScore += 4.5 * w;
                    matchedKeys.push(`标题:${cleanTitle}`);
                    break;
                }
            }
        }

        if (Array.isArray(entry.key) && entry.key.length > 0) {
            let keyMatches = 0;
            for (const rawKey of entry.key) {
                const kStr = String(rawKey || '').trim();
                if (!kStr) continue;
                for (let i = 0; i < newestFirst.length; i++) {
                    const w = RECENCY_WEIGHTS[i] ?? 0.18;
                    if (matchKey(newestFirst[i].text, kStr, Boolean(entry.caseSensitive))) {
                        const specificity = kStr.length >= 4 ? 1.25 : 1.0;
                        const decay = keyMatches === 0 ? 1.0 : 0.55;
                        keywordScore += 3.0 * w * specificity * decay;
                        keyMatches++;
                        if (matchedKeys.length < 4) matchedKeys.push(kStr);
                        break;
                    }
                }
            }
        }

        if (keywordScore > 0) {
            const sec = checkSecondaryKeys(combinedText, entry);
            if (!sec.passed) {
                keywordScore = 0;
                matchedKeys.length = 0;
            } else {
                keywordScore += sec.bonus;
            }
        }

        let isAutoSticky = false;
        let stickyRemaining = 0;
        if (autoStickyRounds > 0) {
            const rec = stickyMap.get(entryKey);
            if (rec && turnIndex >= rec.setAtTurn && turnIndex <= rec.untilTurn) {
                isAutoSticky = true;
                stickyRemaining = Math.max(0, rec.untilTurn - turnIndex);
            }
        }

        scored.push({
            entry,
            entryKey,
            keywordScore: Number(keywordScore.toFixed(2)),
            matchedKeys,
            isAutoSticky,
            stickyRemaining,
        });
    }

    return scored;
}

function pruneL2Cache() {
    const now = Date.now();
    for (const [k, v] of l2Cache.entries()) {
        if (now - v.ts > L2_CACHE_TTL_MS) l2Cache.delete(k);
    }
    while (l2Cache.size > 40) {
        l2Cache.delete(l2Cache.keys().next().value);
    }
}

// ============================================================================
// Tier 2 Brief Block & Tier 3 Graph-Dynamic Roster Block (Zero Overlap)
// ============================================================================

function buildSmartBriefBlock(smartPlan, sortedEntries = [], allActivatedEntries = new Map()) {
    if (!smartPlan?.active) return null;
    const s = getSettings();
    if (s.tieredInjection === false) return null;
    if (!smartPlan.briefKeys || smartPlan.briefKeys.size === 0) return null;

    const entryByKey = new Map((smartPlan.eligibleEntries || sortedEntries).map((e) => [getEntryKey(e), e]));
    const lines = [];
    const includedKeys = new Set();

    for (const key of smartPlan.briefKeys) {
        if (allActivatedEntries instanceof Map && allActivatedEntries.has(key)) continue;
        if (allActivatedEntries instanceof Set && allActivatedEntries.has(key)) continue;
        const entry = entryByKey.get(key);
        if (!entry) continue;

        const title = getEntryTitle(entry).slice(0, 32);
        const cardMeta = resolveEntryCardMeta(entry, s);
        const catTag = cardMeta.category ? `[${cardMeta.category}] ` : '';
        lines.push(`- ${catTag}${title}：${cardMeta.brief}`);
        includedKeys.add(key);
    }

    if (lines.length === 0) return null;

    const text = `<world_lore_brief>\n以下为与当前场景次要关联的背景设定精华摘要（如需详写其细节，直接提及名称即可在下轮展开全文）：\n${lines.join('\n')}\n</world_lore_brief>`;
    return { text, count: lines.length, chars: text.length, includedKeys };
}

function buildGreenLightRosterBlock(smartPlan, sortedEntries = [], allActivatedEntries = new Map(), briefKeys = null) {
    if (!smartPlan?.active) return null;
    const s = getSettings();
    if (s.injectGreenIndex === false) return null;

    const candidates = Array.isArray(smartPlan.eligibleEntries)
        ? smartPlan.eligibleEntries
        : sortedEntries.filter((e) => !e.disable && !e.constant && !isProtectedDatabaseEntry(e));

    const excluded = new Set();
    if (allActivatedEntries instanceof Map) {
        for (const k of allActivatedEntries.keys()) excluded.add(k);
    } else if (allActivatedEntries instanceof Set) {
        for (const k of allActivatedEntries) excluded.add(k);
    }
    if (briefKeys instanceof Set) {
        for (const k of briefKeys) excluded.add(k);
    }

    const unactivated = candidates.filter((e) => !excluded.has(getEntryKey(e)));
    if (unactivated.length === 0) return null;

    const maxItems = Math.max(5, Math.min(200, Number(s.greenIndexMaxItems) || 35));
    let selectedList = unactivated;

    if (unactivated.length > maxItems && s.rosterGraphDynamic !== false) {
        const graph = smartPlan.graph || buildLoreGraph(candidates);
        const dbStateLower = String(smartPlan.dbState || '').toLowerCase();
        const l1ScoreByKey = smartPlan.l1ScoreByKey || new Map();

        const hopBoost = new Map();
        for (const activeKey of excluded) {
            for (const n of (graph.neighbors.get(activeKey) || [])) {
                if (excluded.has(n.key)) continue;
                hopBoost.set(n.key, (hopBoost.get(n.key) || 0) + 100 * n.weight);
            }
        }

        selectedList = [...unactivated]
            .map((entry) => {
                const key = getEntryKey(entry);
                const titleLower = extractCleanTitle(getEntryTitle(entry)).toLowerCase();
                let rank = (hopBoost.get(key) || 0) + (l1ScoreByKey.get(key) || 0) * 25;
                if (dbStateLower && titleLower.length >= 2 && dbStateLower.includes(titleLower)) rank += 60;
                rank += Math.min(40, (graph.inDegree.get(key) || 0) * 4);
                return { entry, rank };
            })
            .sort((a, b) => b.rank - a.rank)
            .slice(0, maxItems)
            .map((x) => x.entry);
    } else {
        selectedList = unactivated.slice(0, maxItems);
    }

    const lines = [];
    for (const entry of selectedList) {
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
    }

    if (lines.length === 0) return null;

    const header = String(s.greenIndexHeader || '').trim() || DEFAULT_GREEN_INDEX_HEADER;
    const text = `<world_lore_index>\n${header}\n${lines.join('\n')}\n</world_lore_index>`;
    return { text, count: lines.length, totalUnactivated: unactivated.length, chars: text.length };
}

function applyAuxExtensionPrompts(briefBlock, rosterBlock) {
    const s = getSettings();
    let position = extension_prompt_types.IN_PROMPT;
    let depth = 0;
    if (s.greenIndexPosition === 'before') {
        position = extension_prompt_types.BEFORE_PROMPT;
    } else if (s.greenIndexPosition === 'depth') {
        position = extension_prompt_types.IN_CHAT;
        depth = Math.max(0, Math.min(20, Number(s.greenIndexDepth) || 4));
    }
    setExtensionPrompt(PROMPT_KEY_BRIEF, briefBlock?.text || '', position, depth, false, extension_prompt_roles.SYSTEM);
    setExtensionPrompt(PROMPT_KEY_ROSTER, rosterBlock?.text || '', position, depth, false, extension_prompt_roles.SYSTEM);
}

function clearAuxExtensionPrompts() {
    setExtensionPrompt(PROMPT_KEY_BRIEF, '', extension_prompt_types.IN_PROMPT, 0, false, extension_prompt_roles.SYSTEM);
    setExtensionPrompt(PROMPT_KEY_ROSTER, '', extension_prompt_types.IN_PROMPT, 0, false, extension_prompt_roles.SYSTEM);
}

// ============================================================================
// Core Recall Planner (S1 + S2 + S3 + S4)
// ============================================================================

async function runSmartRecallPlan({
    sortedEntries = [],
    chat = [],
    isDryRun = false,
    globalScanData = {},
    timedEffects = null,
    forceL2 = false,
    bypassCache = false,
    testMode = false,
} = {}) {
    const t0 = performance.now();
    const s = getSettings();
    const eff = resolveEffectiveMode();

    const acuCount = sortedEntries.filter((e) => !e.disable && isAcuPrefixEntry(e)).length;
    const blueCount = sortedEntries.filter((e) => !e.disable && e.constant == true && !isAcuPrefixEntry(e)).length;

    if (!eff.active) {
        return {
            active: false,
            mode: 'legacy',
            isOverride: eff.isOverride,
            selectedKeys: new Set(),
            briefKeys: new Set(),
            sourceMap: new Map(),
            eligibleEntries: [],
            acuCount,
            blueCount,
            eligibleCount: 0,
            elapsedMs: Math.round(performance.now() - t0),
            isDryRun,
            testMode,
        };
    }

    const eligibleEntries = sortedEntries.filter((e) =>
        isEntryEligibleForSmartRecall(e, globalScanData, timedEffects),
    );
    const graph = buildLoreGraph(eligibleEntries);
    const dbState = (s.useDatabaseContext !== false)
        ? extractReadOnlyDatabaseContext(sortedEntries, s.dbContextMaxChars)
        : '';

    const chatId = getCurrentChatId() || '__default__';
    const { newestFirst, chronological, turnIndex } = collectRecentMessages(chat, s.contextDepth);
    const maxRecall = Math.max(1, Math.min(30, Number(s.maxRecallEntries) || 6));
    const maxBrief = (s.tieredInjection !== false) ? Math.max(0, Math.min(20, Number(s.maxBriefEntries) || 4)) : 0;
    const briefMaxChars = Math.max(80, Math.min(300, Number(s.briefMaxChars) || 160));
    const autoStickyRounds = Math.max(0, Math.min(10, Number(s.autoStickyRounds) || 0));

    if (eligibleEntries.length === 0 || newestFirst.length === 0) {
        const emptyPlan = {
            active: true,
            mode: eff.mode,
            isOverride: eff.isOverride,
            selectedKeys: new Set(),
            briefKeys: new Set(),
            sourceMap: new Map(),
            eligibleEntries,
            graph,
            dbState,
            l1ScoreByKey: new Map(),
            acuCount,
            blueCount,
            eligibleCount: eligibleEntries.length,
            l2Used: false,
            l2Cached: false,
            fallbackUsed: false,
            fallbackReason: eligibleEntries.length === 0 ? '当前无绿灯候选条目（仅数据库/蓝灯，已跳过小模型）' : '暂无对话上下文',
            elapsedMs: Math.round(performance.now() - t0),
            isDryRun,
            testMode,
        };
        if (testMode) {
            const rosterPreview = buildGreenLightRosterBlock(emptyPlan, sortedEntries, new Set(), new Set());
            recordDiagnosticsObject({
                ...emptyPlan,
                briefCount: 0,
                briefPreview: '',
                rosterCount: rosterPreview?.count ?? 0,
                rosterChars: rosterPreview?.chars ?? 0,
                rosterPreview: rosterPreview?.text || '',
                timestamp: new Date().toLocaleTimeString(),
                activatedItems: [],
                totalActivated: 0,
            });
        }
        return emptyPlan;
    }

    // Step 1: L1 scoring
    const scored = scoreEntriesL1(eligibleEntries, newestFirst, chatId, turnIndex, autoStickyRounds);
    const scoredByKey = new Map(scored.map((x) => [x.entryKey, x]));
    const l1ScoreByKey = new Map(scored.map((x) => [x.entryKey, x.keywordScore]));

    const l1KeywordHits = scored.filter((x) => x.keywordScore > 0).sort((a, b) => b.keywordScore - a.keywordScore);
    const l1StickyHits = scored.filter((x) => x.isAutoSticky).sort((a, b) => b.stickyRemaining - a.stickyRemaining || b.keywordScore - a.keywordScore);

    // Step 2: Optional L2 Proactive Tiered Router
    let l2FullKeys = [];
    let l2BriefKeys = [];
    let l2Used = false;
    let l2Cached = false;
    let fallbackUsed = false;
    let fallbackReason = '';
    let rawReply = '';
    let dryRunSkippedL2 = false;
    const l2Model = String(s.model || '').trim();
    const wantsL2 = eff.mode === 'hybrid' || eff.mode === 'ai_only';

    if (wantsL2) {
        if (!l2Model) {
            fallbackUsed = true;
            fallbackReason = '未填写路由小模型名称（请在「模型」页配置），已自动回退 L1';
        } else {
            let catalogCandidates = scored;
            if (scored.length > MAX_CATALOG_ITEMS) {
                const seedKeys = new Set([
                    ...l1KeywordHits.slice(0, 15).map((x) => x.entryKey),
                    ...l1StickyHits.map((x) => x.entryKey),
                ]);
                const hopSet = new Set();
                for (const sk of seedKeys) {
                    for (const n of (graph.neighbors.get(sk) || [])) hopSet.add(n.key);
                }
                catalogCandidates = [...scored]
                    .sort((a, b) => {
                        const aP = (a.keywordScore > 0 ? 1000 + a.keywordScore : 0) + (a.isAutoSticky ? 600 : 0) + (hopSet.has(a.entryKey) ? 300 : 0) + (graph.inDegree.get(a.entryKey) || 0) * 5;
                        const bP = (b.keywordScore > 0 ? 1000 + b.keywordScore : 0) + (b.isAutoSticky ? 600 : 0) + (hopSet.has(b.entryKey) ? 300 : 0) + (graph.inDegree.get(b.entryKey) || 0) * 5;
                        return bP - aP;
                    })
                    .slice(0, MAX_CATALOG_ITEMS);
            }

            const catalog = catalogCandidates.map((item) => {
                const meta = resolveEntryCardMeta(item.entry, s);
                return {
                    entryKey: item.entryKey,
                    category: meta.category,
                    title: getEntryTitle(item.entry),
                    keys: Array.isArray(item.entry.key) ? item.entry.key.slice(0, 6) : [],
                    triggerWhen: meta.triggerWhen,
                    summary: meta.card || compactSummary(item.entry.content, s.summaryMaxChars),
                    chars: String(item.entry.content || '').length,
                };
            });

            const catalogText = catalog.map((item, idx) => {
                const cat = item.category ? `[${item.category.slice(0, 8)}] ` : '';
                const keys = item.keys.length ? ` | 词:${item.keys.join(',')}` : '';
                const trig = item.triggerWhen ? ` | 触发:${item.triggerWhen.replace(/\s+/g, ' ').slice(0, 90)}` : '';
                const sum = item.summary ? ` | 简:${item.summary.replace(/\s+/g, ' ').slice(0, 150)}` : '';
                const sz = item.chars >= 1500 ? ` (${Math.round(item.chars / 100) / 10}k字)` : '';
                return `[${idx}] ${cat}${item.title.slice(0, 50)}${sz}${keys}${trig}${sum}`;
            }).join('\n');

            const contextText = chronological
                .map((m) => `[${m.role === 'user' ? '用户' : '角色'}] ${m.text.replace(/\s+/g, ' ').slice(0, 500)}`)
                .join('\n');

            const dbBlock = dbState ? `【当前数据库剧情状态（只读）】\n${dbState}\n` : '';
            const renderVars = (str) => String(str || '')
                .replace(/\{\{\s*db_state\s*\}\}/g, dbBlock)
                .replace(/\{\{\s*catalog\s*\}\}/g, catalogText)
                .replace(/\{\{\s*context\s*\}\}/g, contextText)
                .replace(/\{\{\s*max_results\s*\}\}/g, String(maxRecall))
                .replace(/\{\{\s*max_brief\s*\}\}/g, String(maxBrief));

            const activeSegs = normalizePromptSegments(s.promptSegments, s.systemPrompt, s.userPromptTemplate)
                .filter((seg) => seg.enabled !== false && seg.content.trim().length > 0);

            let explicitDb = false;
            const messages = [];
            for (const seg of activeSegs) {
                if (/\{\{\s*db_state\s*\}\}/.test(seg.content)) explicitDb = true;
                const content = renderVars(seg.content).trim();
                if (!content) continue;
                const rl = seg.role.toLowerCase();
                messages.push({ role: (rl === 'system' || rl === 'assistant') ? rl : 'user', content });
            }
            if (messages.length === 0) {
                messages.push({ role: 'system', content: renderVars(DEFAULT_SYSTEM_PROMPT) });
                messages.push({ role: 'user', content: renderVars(DEFAULT_USER_PROMPT_TEMPLATE).trim() });
                explicitDb = true;
            }
            if (dbState && !explicitDb) {
                const firstUser = messages.find((m) => m.role === 'user');
                if (firstUser) firstUser.content = `${dbBlock}\n${firstUser.content}`;
            }

            pruneL2Cache();
            const cacheKey = simpleHash(JSON.stringify([
                chatId, l2Model, s.useMainApi ? 'main' : s.apiUrl,
                s.disableThinking !== false, s.tieredInjection !== false,
                messages, maxRecall, maxBrief,
            ]));

            const cachedHit = (!bypassCache && !testMode) ? l2Cache.get(cacheKey) : null;
            if (cachedHit) {
                l2Used = true;
                l2Cached = true;
                l2FullKeys = cachedHit.fullKeys;
                l2BriefKeys = cachedHit.briefKeys;
            } else if (isDryRun && !forceL2) {
                dryRunSkippedL2 = true;
            } else {
                const res = await callSmallLLM(s, {
                    messages,
                    temperature: s.temperature,
                    maxTokens: s.maxTokens,
                    timeoutMs: s.timeoutMs,
                });
                if (!res.ok) {
                    fallbackUsed = true;
                    fallbackReason = res.reason || '路由请求失败，已自动回退 L1';
                } else {
                    rawReply = res.rawReply || '';
                    const parsed = extractTieredIndicesFromReply(rawReply, catalog.length, maxRecall, maxBrief);
                    if (!parsed.parsed) {
                        fallbackUsed = true;
                        fallbackReason = res.hasReasoningOnly
                            ? '小模型深度思考耗尽了 Max Tokens（建议开启「关闭深度思考」或调大 Max Tokens）'
                            : (rawReply ? '小模型未返回有效 JSON（可能是拒答或格式偏移），已回退 L1' : '小模型返回空内容，已回退 L1');
                    } else {
                        l2Used = true;
                        l2FullKeys = parsed.fullIndices.map((idx) => catalog[idx]?.entryKey).filter(Boolean);
                        l2BriefKeys = (s.tieredInjection !== false ? parsed.briefIndices : [])
                            .map((idx) => catalog[idx]?.entryKey)
                            .filter(Boolean);
                        l2Cache.set(cacheKey, {
                            ts: Date.now(),
                            fullKeys: l2FullKeys,
                            briefKeys: l2BriefKeys,
                            elapsedMs: Math.round(performance.now() - t0),
                            model: l2Model,
                        });
                    }
                }
            }
        }
    }

    // Step 3: Merge Full (Tier 1) + Brief (Tier 2)
    const selectedKeys = new Set();
    const briefKeys = new Set();
    const sourceMap = new Map();

    const addFull = (entryKey, source) => {
        if (!entryKey || selectedKeys.has(entryKey) || selectedKeys.size >= maxRecall) return false;
        const info = scoredByKey.get(entryKey);
        selectedKeys.add(entryKey);
        briefKeys.delete(entryKey);
        sourceMap.set(entryKey, {
            source,
            score: info?.keywordScore ?? 0,
            matchedKeys: info?.matchedKeys ?? [],
            stickyRemaining: info?.stickyRemaining ?? 0,
        });
        return true;
    };

    const addBrief = (entryKey, source) => {
        if (maxBrief <= 0 || !entryKey || selectedKeys.has(entryKey) || briefKeys.has(entryKey) || briefKeys.size >= maxBrief) return false;
        const info = scoredByKey.get(entryKey);
        const contentLen = String(info?.entry?.content || '').length;
        if (contentLen > 0 && contentLen <= briefMaxChars + 80 && selectedKeys.size < maxRecall) {
            return addFull(entryKey, source === 'ai_brief' ? 'ai' : source);
        }
        briefKeys.add(entryKey);
        sourceMap.set(entryKey, {
            source,
            score: info?.keywordScore ?? 0,
            matchedKeys: info?.matchedKeys ?? [],
            stickyRemaining: info?.stickyRemaining ?? 0,
        });
        return true;
    };

    if (eff.mode === 'l1') {
        for (const item of l1KeywordHits) {
            if (!addFull(item.entryKey, 'l1_key')) addBrief(item.entryKey, 'l1_brief');
        }
        for (const item of l1StickyHits) addFull(item.entryKey, 'sticky');
    } else if (eff.mode === 'ai_only') {
        if (l2Used) {
            for (const key of l2FullKeys) addFull(key, 'ai');
            for (const item of l1StickyHits) addFull(item.entryKey, 'sticky');
            for (const key of l2BriefKeys) addBrief(key, 'ai_brief');
        } else {
            for (const item of l1KeywordHits) {
                if (!addFull(item.entryKey, 'l1_key')) addBrief(item.entryKey, 'l1_brief');
            }
            for (const item of l1StickyHits) addFull(item.entryKey, 'sticky');
        }
    } else {
        for (const key of l2FullKeys) addFull(key, 'ai');
        const l1Threshold = l2Used ? 2.5 : 0.01;
        for (const item of l1KeywordHits) {
            if (item.keywordScore >= l1Threshold) {
                if (!addFull(item.entryKey, 'l1_key')) addBrief(item.entryKey, 'l1_brief');
            }
        }
        for (const item of l1StickyHits) addFull(item.entryKey, 'sticky');
        for (const key of l2BriefKeys) addBrief(key, 'ai_brief');
    }

    // Graph 1-hop brief enrichment
    if (s.tieredInjection !== false && s.rosterGraphDynamic !== false && briefKeys.size < maxBrief && selectedKeys.size > 0) {
        const hopScores = new Map();
        for (const fk of selectedKeys) {
            for (const n of (graph.neighbors.get(fk) || [])) {
                if (selectedKeys.has(n.key) || briefKeys.has(n.key)) continue;
                hopScores.set(n.key, (hopScores.get(n.key) || 0) + n.weight);
            }
        }
        for (const [hk] of [...hopScores.entries()].filter(([, w]) => w >= 2.0).sort((a, b) => b[1] - a[1])) {
            if (briefKeys.size >= maxBrief) break;
            addBrief(hk, 'graph_brief');
        }
    }

    // Auto-Sticky update (real generations only)
    if (!isDryRun && !testMode && autoStickyRounds > 0) {
        const stickyMap = getChatStickyMap(chatId);
        for (const [k, rec] of stickyMap.entries()) {
            if (turnIndex > rec.untilTurn || turnIndex < rec.setAtTurn) stickyMap.delete(k);
        }
        for (const k of selectedKeys) {
            const meta = sourceMap.get(k);
            if (meta && (meta.source === 'ai' || meta.source === 'l1_key')) {
                stickyMap.set(k, { setAtTurn: turnIndex, untilTurn: turnIndex + autoStickyRounds, lastSource: meta.source });
            }
        }
    }

    const plan = {
        active: true,
        mode: eff.mode,
        isOverride: eff.isOverride,
        selectedKeys,
        briefKeys,
        sourceMap,
        eligibleEntries,
        graph,
        dbState,
        l1ScoreByKey,
        acuCount,
        blueCount,
        eligibleCount: eligibleEntries.length,
        l2Used,
        l2Cached,
        l2Model,
        dryRunSkippedL2,
        fallbackUsed,
        fallbackReason,
        rawReply,
        elapsedMs: Math.round(performance.now() - t0),
        isDryRun,
        testMode,
    };

    if (testMode) {
        const items = [];
        for (const k of selectedKeys) {
            const info = scoredByKey.get(k);
            const meta = sourceMap.get(k);
            items.push({ title: getEntryTitle(info?.entry), world: info?.entry?.world || '', source: meta?.source || 'l1_key', score: meta?.score || 0, matchedKeys: meta?.matchedKeys || [] });
        }
        for (const k of briefKeys) {
            const info = scoredByKey.get(k);
            const meta = sourceMap.get(k);
            items.push({ title: getEntryTitle(info?.entry), world: info?.entry?.world || '', source: meta?.source || 'ai_brief', score: meta?.score || 0, matchedKeys: meta?.matchedKeys || [] });
        }
        const briefBlock = buildSmartBriefBlock(plan, sortedEntries, selectedKeys);
        const rosterBlock = buildGreenLightRosterBlock(plan, sortedEntries, selectedKeys, briefBlock?.includedKeys || briefKeys);
        recordDiagnosticsObject({
            ...plan,
            briefCount: briefBlock?.count ?? 0,
            briefChars: briefBlock?.chars ?? 0,
            briefPreview: briefBlock?.text || '',
            rosterCount: rosterBlock?.count ?? 0,
            rosterTotalUnactivated: rosterBlock?.totalUnactivated ?? 0,
            rosterChars: rosterBlock?.chars ?? 0,
            rosterPreview: rosterBlock?.text || '',
            timestamp: new Date().toLocaleTimeString(),
            activatedItems: items,
            totalActivated: items.length,
        });
    }

    return plan;
}

// ============================================================================
// Official ST Hooks: generate_interceptor + WORLDINFO_SCAN_DONE
// ============================================================================

async function smartWorldInfoInterceptor(coreChat, contextSize, abort, type) {
    try {
        const eff = resolveEffectiveMode();
        if (!eff.active) {
            pendingInterceptorPlan = null;
            clearAuxExtensionPrompts();
            return;
        }
        const sortedEntries = await getSortedEntries();
        const plan = await runSmartRecallPlan({
            sortedEntries,
            chat: coreChat,
            isDryRun: false,
            globalScanData: { trigger: type || 'normal' },
            timedEffects: null,
        });
        pendingInterceptorPlan = { plan, ts: Date.now() };
        // Pre-set auxiliary prompts so even if no WI entries exist they are ready
        const briefBlock = buildSmartBriefBlock(plan, sortedEntries, plan.selectedKeys);
        const rosterBlock = buildGreenLightRosterBlock(plan, sortedEntries, plan.selectedKeys, briefBlock?.includedKeys || plan.briefKeys);
        applyAuxExtensionPrompts(briefBlock, rosterBlock);
    } catch (err) {
        console.warn('[SmartWorldInfo] interceptor warning:', err);
        pendingInterceptorPlan = null;
    }
}
globalThis.smartWorldInfoInterceptor = smartWorldInfoInterceptor;

async function onWorldInfoScanDone(args) {
    try {
        if (!args || !args.activated || !(args.activated.entries instanceof Map)) return;
        const eff = resolveEffectiveMode();
        const isFinalPass = !args.state?.next;

        if (!eff.active) {
            clearAuxExtensionPrompts();
            if (isFinalPass) {
                const sorted = args.sortedEntries || [];
                const acuCount = sorted.filter((e) => !e.disable && isAcuPrefixEntry(e)).length;
                const blueCount = sorted.filter((e) => !e.disable && e.constant == true && !isAcuPrefixEntry(e)).length;
                recordOutcomeFromActivated({ active: false, mode: 'legacy', acuCount, blueCount, eligibleCount: 0, elapsedMs: 0, isDryRun: false }, args.activated.entries, null, null);
            }
            return;
        }

        const isRealGen = Boolean(pendingInterceptorPlan && (Date.now() - pendingInterceptorPlan.ts < 30_000));
        let plan = isRealGen ? pendingInterceptorPlan.plan : null;

        if (!plan && isFinalPass) {
            plan = await runSmartRecallPlan({
                sortedEntries: args.sortedEntries || [],
                chat: [],
                isDryRun: true,
                timedEffects: args.timedEffects || null,
            });
        }

        if (!plan) return;

        const sorted = args.sortedEntries || [];
        const entryByKey = new Map(sorted.map((e) => [getEntryKey(e), e]));

        // 1. Prune unwanted native green-light triggers (preserving 100% ACU / blue-light / native sticky / @@activate)
        for (const [key, entry] of [...args.activated.entries.entries()]) {
            if (isProtectedDatabaseEntry(entry)) continue;
            if (Array.isArray(entry.decorators) && entry.decorators.includes('@@activate')) continue;
            if (args.timedEffects?.isEffectActive?.('sticky', entry)) continue;
            if (entry.delayUntilRecursion && (args.state?.loopCount || 0) > 1) continue;
            if (!plan.selectedKeys.has(key)) {
                args.activated.entries.delete(key);
            }
        }

        // 2. Inject Smart Recall full hits
        for (const key of plan.selectedKeys) {
            if (!args.activated.entries.has(key)) {
                const entry = entryByKey.get(key);
                if (entry && !entry.disable && !isProtectedDatabaseEntry(entry)) {
                    args.activated.entries.set(key, entry);
                }
            }
        }

        // 3. On final scan loop, apply exact zero-overlap Tier 2 brief + Tier 3 dynamic roster & update diagnostics
        if (isFinalPass) {
            const briefBlock = buildSmartBriefBlock(plan, sorted, args.activated.entries);
            const rosterBlock = buildGreenLightRosterBlock(plan, sorted, args.activated.entries, briefBlock?.includedKeys || null);
            applyAuxExtensionPrompts(briefBlock, rosterBlock);
            recordOutcomeFromActivated(plan, args.activated.entries, rosterBlock, briefBlock);
            if (isRealGen) pendingInterceptorPlan = null;
        }
    } catch (err) {
        console.warn('[SmartWorldInfo] WORLDINFO_SCAN_DONE handler warning:', err);
    }
}

function recordOutcomeFromActivated(smartPlan, activatedMap, rosterBlock, briefBlock) {
    if (!smartPlan) return;
    if (smartPlan.isDryRun && lastDiagnostics && !lastDiagnostics.isDryRun && !lastDiagnostics.testMode) return;

    const items = [];
    for (const entry of activatedMap.values()) {
        const key = getEntryKey(entry);
        let source = 'native';
        let score = 0;
        let matchedKeys = [];
        if (isAcuPrefixEntry(entry)) source = 'acu';
        else if (entry.constant) source = 'blue';
        else if (smartPlan.active && smartPlan.sourceMap?.has(key)) {
            const m = smartPlan.sourceMap.get(key);
            source = m.source;
            score = m.score;
            matchedKeys = m.matchedKeys || [];
        }
        items.push({ title: getEntryTitle(entry), world: entry.world || '', source, score, matchedKeys });
    }

    if (briefBlock?.includedKeys && smartPlan.eligibleEntries) {
        const byKey = new Map(smartPlan.eligibleEntries.map((e) => [getEntryKey(e), e]));
        for (const bk of briefBlock.includedKeys) {
            const entry = byKey.get(bk);
            if (!entry) continue;
            const m = smartPlan.sourceMap?.get(bk);
            items.push({ title: getEntryTitle(entry), world: entry.world || '', source: m?.source || 'ai_brief', score: m?.score || 0, matchedKeys: m?.matchedKeys || [] });
        }
    }

    recordDiagnosticsObject({
        ...smartPlan,
        briefCount: briefBlock?.count ?? 0,
        briefChars: briefBlock?.chars ?? 0,
        briefPreview: briefBlock?.text || '',
        rosterCount: rosterBlock?.count ?? 0,
        rosterTotalUnactivated: rosterBlock?.totalUnactivated ?? 0,
        rosterChars: rosterBlock?.chars ?? 0,
        rosterPreview: rosterBlock?.text || '',
        timestamp: new Date().toLocaleTimeString(),
        activatedItems: items,
        totalActivated: items.length,
    });
}

function recordDiagnosticsObject(diag) {
    lastDiagnostics = diag;
    syncAllSurfaces();
}

// ============================================================================
// Scheme 1: AI Lore Card Compiler (Batch & Single-Entry)
// ============================================================================

async function compileEntriesToCards(entriesToCompile, { forceAll = false, onProgress = null } = {}) {
    const s = getSettings();
    if (!String(s.model || '').trim()) {
        return { ok: false, error: '请先在「模型」页填写或拉取一个小模型名称。', compiled: 0, skipped: 0, failed: 0 };
    }
    const cards = getCardsStore();
    const todo = [];
    let skipped = 0;

    for (const entry of entriesToCompile) {
        const entryKey = getEntryKey(entry);
        const hash = getEntryContentHash(entry);
        const prev = cards[entryKey];
        if (!forceAll && prev && prev.card && (prev.source === 'manual' || (prev.hash === hash && prev.brief))) {
            skipped++;
            continue;
        }
        todo.push({ entry, entryKey, hash });
    }

    if (todo.length === 0) {
        return { ok: true, compiled: 0, skipped, failed: 0 };
    }

    const BATCH_SIZE = 8;
    let compiled = 0;
    let failed = 0;
    let lastError = '';

    const compileSystem =
        '你是一个客观的「设定档案压缩器」。请把每条世界书设定提炼为高密度检索名片，不做道德评判，严格只输出纯 JSON 数组，每个元素格式：{"idx":0,"category":"人物|地点|势力|规则|物品|设定","card":"35~50字一句话身份关系与核心特点","brief":"110~160字精华设定摘要（外貌/性格/关键背景/规则要点）","triggerWhen":"20~40字说明剧情出现什么场景或线索时应引入本条目"}。';

    for (let offset = 0; offset < todo.length; offset += BATCH_SIZE) {
        const batch = todo.slice(offset, offset + BATCH_SIZE);
        onProgress?.(offset, todo.length);

        const batchText = batch.map((it, i) => {
            const title = getEntryTitle(it.entry).slice(0, 50);
            const keys = Array.isArray(it.entry.key) && it.entry.key.length ? ` | 关键词: ${it.entry.key.slice(0, 8).join(', ')}` : '';
            const body = String(it.entry.content || '').replace(/\s+/g, ' ').slice(0, 1400);
            return `[${i}] 标题: ${title}${keys}\n正文: ${body}`;
        }).join('\n---\n');

        const res = await callSmallLLM(s, {
            messages: [
                { role: 'system', content: compileSystem },
                { role: 'user', content: `请为以下 ${batch.length} 条设定生成 JSON 数组（必须保留 idx 0..${batch.length - 1}）：\n\n${batchText}` },
            ],
            temperature: 0.15,
            maxTokens: 2200,
            timeoutMs: 25_000,
        });

        if (!res.ok) {
            failed += batch.length;
            lastError = res.reason || '请求失败';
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
            failed += batch.length;
            lastError = '小模型返回非 JSON 数组';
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
            const triggerWhen = String(obj.triggerWhen || '').trim().slice(0, 100);
            const category = String(obj.category || '设定').trim().slice(0, 12);
            if (!card) continue;
            cards[src.entryKey] = {
                hash: src.hash,
                category,
                card,
                brief: brief || card,
                triggerWhen,
                source: 'ai',
                updatedAt: now,
            };
            compiled++;
            batchOk++;
        }
        failed += Math.max(0, batch.length - batchOk);
        saveSettingsDebounced();
    }

    if (compiled > 0) {
        l2Cache.clear();
        await saveSettings();
    }
    return { ok: compiled > 0 || failed === 0, compiled, skipped, failed, error: failed > 0 ? lastError : '' };
}

// ============================================================================
// UI Layer (Pure Monochrome OLED, 5 Crisp Tabs, Cards Viewer, Save Prompts Btn)
// ============================================================================

const MODE_SHORT = { hybrid: 'L1+AI', l1: '仅L1', ai_only: '仅AI', legacy: '老模式' };
const MODE_LABELS = { hybrid: 'L1 + AI前瞻路由', l1: '仅 L1 本地增强', ai_only: '仅 AI 前瞻路由', legacy: '原生老模式' };
const SOURCE_LABELS = {
    ai: { text: 'AI 全文', cls: 'swi-tag-bright' },
    ai_brief: { text: 'AI 摘要', cls: 'swi-tag-mid' },
    graph_brief: { text: '图谱摘要', cls: 'swi-tag-mid' },
    l1_key: { text: 'L1 全文', cls: 'swi-tag-bright' },
    l1_brief: { text: 'L1 摘要', cls: 'swi-tag-mid' },
    sticky: { text: 'L1 黏性', cls: 'swi-tag-mid' },
    blue: { text: '蓝灯', cls: 'swi-tag-muted' },
    acu: { text: 'ACU', cls: 'swi-tag-muted' },
    native: { text: '原生', cls: 'swi-tag-muted' },
};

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
    notifyToast('info', s.enabled ? '已开启「智能召回（新模式）」' : '已关闭，用回「酒馆原生世界书（老模式）」');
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
                <label class="checkbox_label margin0 swi-wi-check" title="勾选=新智能召回模式；取消=100%用回酒馆原生老模式">
                    <input type="checkbox" id="swi-wi-quick-toggle" />
                    <span>智能召回</span>
                </label>
                <span id="swi-wi-mode-badge" class="swi-wi-badge">L1+AI</span>
            </div>
            <div class="swi-wi-actions">
                <div id="swi-wi-open-test" class="menu_button menu_button_icon swi-wi-btn-icon" title="测试当前聊天召回">
                    <i class="fa-solid fa-flask"></i>
                </div>
                <div id="swi-wi-open-settings" class="menu_button menu_button_icon swi-wi-btn" title="打开智能世界书设置与名片库">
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
            badge.textContent = eff.isOverride ? `卡·${MODE_SHORT[eff.mode] || eff.mode}` : (MODE_SHORT[eff.mode] || eff.mode);
            badge.classList.toggle('is-on', eff.active);
        }
    } catch { /* ignore */ }
}

// ---------- Monochrome OLED 5-Tab Modal ----------

function buildPopupHtml() {
    return `
<div id="smart-wi-modal" class="swi-modal">
  <div class="swi-top">
    <div class="swi-head-row">
      <div class="swi-brand">
        <span class="swi-brand-star">✦</span>
        <span class="swi-brand-title">智能世界书召回</span>
      </div>
    </div>

    <div class="swi-segbar" role="tablist">
      <button type="button" class="swi-segbar__btn" data-tab="strategy" role="tab">策略</button>
      <button type="button" class="swi-segbar__btn" data-tab="cards" role="tab">名片</button>
      <button type="button" class="swi-segbar__btn" data-tab="model" role="tab">模型</button>
      <button type="button" class="swi-segbar__btn" data-tab="prompts" role="tab">提示词</button>
      <button type="button" class="swi-segbar__btn" data-tab="diag" role="tab">诊断</button>
    </div>
  </div>

  <div class="swi-body">
    <!-- TAB 1: Strategy -->
    <div class="swi-pane" data-pane="strategy">
      <div class="swi-group">
        <div class="swi-group-title">运行方式</div>
        <div class="swi-row">
          <div class="swi-row-info">
            <div class="swi-row-label">召回引擎策略</div>
            <div class="swi-row-desc">混合模式兼顾前瞻精准与容错；高敏免审核可切纯 L1</div>
          </div>
          <div class="swi-row-ctrl">
            <select id="swi-mode" class="text_pole">
              <option value="hybrid">L1 + AI 前瞻混合路由（推荐）</option>
              <option value="l1">仅 L1 本地增强（0 延迟无审查）</option>
              <option value="ai_only">仅 L2 AI 路由（失败回退 L1）</option>
            </select>
          </div>
        </div>
        <div class="swi-row">
          <div class="swi-row-info">
            <div class="swi-row-label">当前角色独立覆盖</div>
            <div class="swi-row-desc">角色：<span id="swi-cur-char-name">未选择角色</span></div>
          </div>
          <div class="swi-row-ctrl">
            <select id="swi-char-override" class="text_pole">
              <option value="inherit">跟随全局开关</option>
              <option value="off">强制用回原生老模式</option>
              <option value="l1">此卡仅 L1（NSFW 零审核）</option>
              <option value="hybrid">此卡强制 L1 + AI</option>
              <option value="ai_only">此卡强制仅 AI</option>
            </select>
          </div>
        </div>
      </div>

      <div class="swi-group">
        <div class="swi-group-title">四大智能增强开关</div>
        <div class="swi-row swi-row-check">
          <div class="swi-row-info">
            <div class="swi-row-label">绿灯常驻轻索引（解决「不提就不知道存在」）</div>
            <div class="swi-row-desc">未展开的绿灯压缩为一句话名片常驻主模型视野；被提及后自动展开全文并去重</div>
          </div>
          <label class="checkbox_label margin0"><input type="checkbox" id="swi-inject-green-index" /></label>
        </div>
        <div class="swi-row swi-row-check">
          <div class="swi-row-info">
            <div class="swi-row-label">关系图谱 1 跳扩散 + 大世界书动态轻索引</div>
            <div class="swi-row-desc">自动识别条目正文交叉提及关系，大世界书优先浮现与当前在场人物关联的配角/地点</div>
          </div>
          <label class="checkbox_label margin0"><input type="checkbox" id="swi-roster-graph-dynamic" /></label>
        </div>
        <div class="swi-row swi-row-check">
          <div class="swi-row-info">
            <div class="swi-row-label">只读联动数据库状态做前瞻预判</div>
            <div class="swi-row-desc">只读提取数据库当前地点/在场人物/纪要摘要喂给路由模型，当轮提前预加载</div>
          </div>
          <label class="checkbox_label margin0"><input type="checkbox" id="swi-use-db-context" /></label>
        </div>
        <div class="swi-row swi-row-check">
          <div class="swi-row-info">
            <div class="swi-row-label">三级分级注入（全文 / 精华摘要 / 轻索引）</div>
            <div class="swi-row-desc">核心条目注全文，次要/超长百科仅注精华摘要，防止单条万字设定稀释注意力</div>
          </div>
          <label class="checkbox_label margin0"><input type="checkbox" id="swi-tiered-injection" /></label>
        </div>
      </div>

      <div class="swi-group">
        <div class="swi-group-title">召回、摘要与轻索引参数</div>
        <div class="swi-num-grid">
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">全文召回上限</span>
            <input type="number" id="swi-max-recall" class="text_pole" min="1" max="30" step="1" />
            <span class="swi-num-tile__hint">每轮最多注入完整正文条数</span>
          </label>
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">精华摘要上限</span>
            <input type="number" id="swi-max-brief" class="text_pole" min="0" max="20" step="1" />
            <span class="swi-num-tile__hint">次要/关联条目摘要条数</span>
          </label>
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">自动黏性轮数</span>
            <input type="number" id="swi-sticky-rounds" class="text_pole" min="0" max="10" step="1" />
            <span class="swi-num-tile__hint">全文命中后连续保活轮数</span>
          </label>
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">扫描对话楼层</span>
            <input type="number" id="swi-context-depth" class="text_pole" min="1" max="12" step="1" />
            <span class="swi-num-tile__hint">送入 L1 / L2 的最近楼数</span>
          </label>
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">轻索引上限条数</span>
            <input type="number" id="swi-green-index-max" class="text_pole" min="5" max="200" step="5" />
            <span class="swi-num-tile__hint">大世界书动态精选条数</span>
          </label>
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">轻索引注入位置</span>
            <select id="swi-green-index-pos" class="text_pole">
              <option value="after">提示词后（推荐）</option>
              <option value="before">提示词前</option>
              <option value="depth">指定聊天深度</option>
            </select>
            <span class="swi-num-tile__hint">同时适用于精华摘要块</span>
          </label>
        </div>
        <div id="swi-roster-depth-wrap" class="swi-stack-field" style="display:none;">
          <label for="swi-green-index-depth">注入深度（0 = 最新消息后，默认 4）</label>
          <input type="number" id="swi-green-index-depth" class="text_pole" min="0" max="20" step="1" />
        </div>
        <div class="swi-num-grid">
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">摘要单条字数</span>
            <input type="number" id="swi-brief-chars" class="text_pole" min="80" max="300" step="20" />
          </label>
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">未编译回退简介字数</span>
            <input type="number" id="swi-green-index-chars" class="text_pole" min="12" max="160" step="6" />
          </label>
        </div>
        <div class="swi-stack-field">
          <label for="swi-green-index-header">轻索引引导说明（主模型看到的抬头）</label>
          <textarea id="swi-green-index-header" class="text_pole" rows="2"></textarea>
        </div>
      </div>

      <div class="swi-group">
        <div class="swi-group-title">数据库硬隔离</div>
        <div class="swi-row swi-row-check">
          <div class="swi-row-info">
            <div class="swi-row-label">透传数据库与蓝灯条目</div>
            <div class="swi-row-desc">蓝灯常驻及下方前缀条目 100% 走酒馆原生逻辑，绝不进轻索引也不干扰填表</div>
          </div>
          <label class="checkbox_label margin0"><input type="checkbox" id="swi-acu-protect" /></label>
        </div>
        <div class="swi-stack-field">
          <label for="swi-acu-prefixes">受保护标题前缀（逗号分隔）</label>
          <input type="text" id="swi-acu-prefixes" class="text_pole" />
        </div>
      </div>
    </div>

    <!-- TAB 2: Lore Cards Viewer & Editor -->
    <div class="swi-pane" data-pane="cards" style="display:none;">
      <div class="swi-group">
        <div class="swi-group-title">世界书名片库（预览 · 手动微调 · 一键预编译）</div>
        <div id="swi-cards-summary" class="swi-row-desc">正在读取当前世界书绿灯条目…</div>
        <div class="swi-cards-toolbar">
          <div id="swi-compile-cards-btn" class="menu_button menu_button_icon swi-btn-primary">
            <i class="fa-solid fa-wand-magic-sparkles"></i>
            <span>预编译未编译条目</span>
          </div>
          <div id="swi-export-cards-btn" class="menu_button menu_button_icon swi-fit-btn" title="导出名片缓存 JSON">
            <i class="fa-solid fa-file-export"></i>
            <span>导出</span>
          </div>
          <div id="swi-import-cards-btn" class="menu_button menu_button_icon swi-fit-btn" title="导入名片缓存 JSON">
            <i class="fa-solid fa-file-import"></i>
            <span>导入</span>
          </div>
          <div id="swi-clear-cards-btn" class="menu_button menu_button_icon swi-fit-btn" title="清空已保存的名片缓存">
            <i class="fa-solid fa-trash-can"></i>
          </div>
          <input type="file" id="swi-import-cards-file" accept=".json,application/json" style="display:none;" />
        </div>
        <input type="text" id="swi-cards-search" class="text_pole swi-cards-search" placeholder="搜索条目标题、分类、名片或触发条件…" />
        <div id="swi-cards-list" class="swi-cards-list"></div>
      </div>
    </div>

    <!-- TAB 3: Model & API -->
    <div class="swi-pane" data-pane="model" style="display:none;">
      <div class="swi-group">
        <div class="swi-group-title">路由与名片编译小模型</div>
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

      <div class="swi-group">
        <div class="swi-group-title">请求参数</div>
        <div class="swi-num-grid swi-num-grid-3">
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">超时回退 (ms)</span>
            <input type="number" id="swi-timeout" class="text_pole" min="1500" max="20000" step="500" />
          </label>
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">Temperature</span>
            <input type="number" id="swi-temperature" class="text_pole" min="0" max="1.5" step="0.05" />
          </label>
          <label class="swi-num-tile">
            <span class="swi-num-tile__k">Max Tokens</span>
            <input type="number" id="swi-max-tokens" class="text_pole" min="64" max="2048" step="64" />
          </label>
        </div>
      </div>
    </div>

    <!-- TAB 4: Prompt Segments (shujuku style + Explicit Save Button) -->
    <div class="swi-pane" data-pane="prompts" style="display:none;">
      <div class="swi-prompts-bar">
        <div class="swi-var-chips">
          <span class="swi-var-label">变量:</span>
          <code class="swi-var-chip" data-var="{{db_state}}">{{db_state}}</code>
          <code class="swi-var-chip" data-var="{{context}}">{{context}}</code>
          <code class="swi-var-chip" data-var="{{catalog}}">{{catalog}}</code>
          <code class="swi-var-chip" data-var="{{max_results}}">{{max_results}}</code>
          <code class="swi-var-chip" data-var="{{max_brief}}">{{max_brief}}</code>
        </div>
        <div class="swi-prompts-actions">
          <div id="swi-reset-prompts" class="menu_button menu_button_icon swi-fit-btn" title="恢复默认前瞻分级提示词段落">
            <i class="fa-solid fa-rotate-left"></i>
            <span>恢复默认</span>
          </div>
          <div id="swi-save-prompts" class="menu_button menu_button_icon swi-btn-primary" title="立即保存提示词并清缓存生效">
            <i class="fa-solid fa-floppy-disk"></i>
            <span id="swi-save-prompts-label">保存提示词</span>
          </div>
        </div>
      </div>

      <div class="swi-prompt-segs">
        <div class="swi-prompt-segs__add">
          <div id="swi-seg-add-top" class="menu_button menu_button_icon swi-prompt-segs__add-btn">
            <i class="fa-solid fa-plus"></i>
            <span>在最上方插入</span>
          </div>
        </div>

        <ol id="swi-seg-list" class="swi-prompt-segs__list"></ol>

        <div class="swi-prompt-segs__add">
          <div id="swi-seg-add-bottom" class="menu_button menu_button_icon swi-prompt-segs__add-btn">
            <i class="fa-solid fa-plus"></i>
            <span>在最下方插入</span>
          </div>
        </div>
      </div>
    </div>

    <!-- TAB 5: Diagnostics -->
    <div class="swi-pane" data-pane="diag" style="display:none;">
      <div class="swi-diag-toolbar">
        <div id="swi-test-recall-btn" class="menu_button menu_button_icon swi-btn-primary">
          <i class="fa-solid fa-play"></i>
          <span>测试当前聊天召回</span>
        </div>
        <div id="swi-clear-sticky-btn" class="menu_button menu_button_icon swi-fit-btn" title="清空当前聊天的自动黏性与路由缓存">
          <i class="fa-solid fa-broom"></i>
          <span>清黏性</span>
        </div>
      </div>
      <div id="swi-diagnostics-box" class="swi-diag-area">
        <div class="swi-diag-empty">尚未触发世界书扫描。点击上方「测试当前聊天召回」或正常发消息即可查看本轮命中、图谱与轻索引详情。</div>
      </div>
    </div>
  </div>
</div>`;
}

// ---------- Cards Tab Rendering & Inline Editor ----------

const CARD_SOURCE_BADGE = {
    ai: { text: 'AI 名片', cls: 'swi-tag-bright' },
    manual: { text: '手动编辑', cls: 'swi-tag-bright' },
    acu_meta: { text: '自带 Skill', cls: 'swi-tag-mid' },
    raw: { text: '未编译(首句)', cls: 'swi-tag-muted' },
};

async function renderCardsTab() {
    if (!activePopupRoot) return;
    const summaryEl = activePopupRoot.querySelector('#swi-cards-summary');
    const listEl = activePopupRoot.querySelector('#swi-cards-list');
    if (!listEl) return;

    try {
        const s = getSettings();
        const entries = await getSortedEntries();
        const green = entries.filter((e) => !e.disable && !e.constant && !isProtectedDatabaseEntry(e));

        let aiCnt = 0, manualCnt = 0, acuCnt = 0, rawCnt = 0;
        const resolved = green.map((entry) => {
            const meta = resolveEntryCardMeta(entry, s);
            if (meta.source === 'ai') aiCnt++;
            else if (meta.source === 'manual') manualCnt++;
            else if (meta.source === 'acu_meta') acuCnt++;
            else rawCnt++;
            return { entry, key: getEntryKey(entry), title: getEntryTitle(entry), meta };
        });

        if (summaryEl) {
            if (green.length === 0) {
                summaryEl.textContent = '当前角色暂无普通绿灯条目（全部为数据库/蓝灯常驻）。';
            } else {
                summaryEl.textContent = `当前绿灯共 ${green.length} 条 · AI名片 ${aiCnt} · 手动 ${manualCnt} · 自带Skill ${acuCnt} · 待编译 ${rawCnt}`;
            }
        }

        const q = cardsSearchQuery.trim().toLowerCase();
        const filtered = q
            ? resolved.filter((x) =>
                x.title.toLowerCase().includes(q)
                || x.meta.category.toLowerCase().includes(q)
                || x.meta.card.toLowerCase().includes(q)
                || x.meta.brief.toLowerCase().includes(q)
                || x.meta.triggerWhen.toLowerCase().includes(q),
            )
            : resolved;

        if (filtered.length === 0) {
            listEl.innerHTML = `<div class="swi-diag-empty">${green.length === 0 ? '暂无绿灯条目可显示。' : '没有匹配搜索条件的名片。'}</div>`;
            return;
        }

        listEl.innerHTML = '';
        for (const item of filtered) {
            const { entry, key, title, meta } = item;
            const badge = CARD_SOURCE_BADGE[meta.source] || CARD_SOURCE_BADGE.raw;
            const charLen = String(entry.content || '').length;

            const cardEl = document.createElement('div');
            cardEl.className = 'swi-card-item';

            const head = document.createElement('div');
            head.className = 'swi-card-head';
            head.innerHTML = `
                <span class="swi-tag ${badge.cls}">${badge.text}</span>
                ${meta.category ? `<span class="swi-tag swi-tag-muted">${escapeHtml(meta.category)}</span>` : ''}
                <span class="swi-card-title">${escapeHtml(title)}</span>
                <span class="swi-card-world">${escapeHtml(entry.world || '')} · ${charLen}字</span>
            `;

            const headActs = document.createElement('div');
            headActs.className = 'swi-card-head-acts';

            const recompileBtn = document.createElement('div');
            recompileBtn.className = 'menu_button menu_button_icon swi-seg-act';
            recompileBtn.title = '用小模型重新编译这一条名片';
            recompileBtn.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i>';
            recompileBtn.addEventListener('click', async () => {
                recompileBtn.classList.add('disabled');
                try {
                    const res = await compileEntriesToCards([entry], { forceAll: true });
                    if (res.ok && res.compiled > 0) {
                        notifyToast('success', `已重新编译「${title}」`);
                        renderCardsTab();
                    } else {
                        notifyToast('warning', `编译失败：${res.error || '请检查模型配置'}`);
                    }
                } finally {
                    recompileBtn.classList.remove('disabled');
                }
            });

            const editToggleBtn = document.createElement('div');
            editToggleBtn.className = 'menu_button menu_button_icon swi-seg-act';
            editToggleBtn.title = '展开手动编辑名片';
            editToggleBtn.innerHTML = '<i class="fa-solid fa-pen"></i>';

            headActs.appendChild(recompileBtn);
            headActs.appendChild(editToggleBtn);
            head.appendChild(headActs);

            const body = document.createElement('div');
            body.className = 'swi-card-body';
            body.innerHTML = `
                <div class="swi-card-kv"><span class="swi-card-k">名片</span><span class="swi-card-v">${escapeHtml(meta.card || '(空)')}</span></div>
                <div class="swi-card-kv"><span class="swi-card-k">摘要</span><span class="swi-card-v">${escapeHtml(meta.brief || '(空)')}</span></div>
                ${meta.triggerWhen ? `<div class="swi-card-kv"><span class="swi-card-k">触发</span><span class="swi-card-v">${escapeHtml(meta.triggerWhen)}</span></div>` : ''}
            `;

            const editBox = document.createElement('div');
            editBox.className = 'swi-card-edit';
            editBox.style.display = 'none';
            editBox.innerHTML = `
                <input type="text" class="text_pole swi-ce-cat" placeholder="分类（如 人物 / 地点 / 规则）" value="${escapeHtml(meta.category)}" />
                <textarea class="text_pole swi-ce-card" rows="2" placeholder="一句话名片（用于常驻轻索引和路由目录）">${escapeHtml(meta.card)}</textarea>
                <textarea class="text_pole swi-ce-brief" rows="3" placeholder="精华摘要（用于 brief 分级注入）">${escapeHtml(meta.brief)}</textarea>
                <input type="text" class="text_pole swi-ce-trig" placeholder="触发条件（何时引入该条目）" value="${escapeHtml(meta.triggerWhen)}" />
                <div class="swi-input-bar" style="justify-content:flex-end;">
                    <div class="menu_button menu_button_icon swi-btn-primary swi-ce-save">
                        <i class="fa-solid fa-floppy-disk"></i><span>保存名片</span>
                    </div>
                </div>
            `;

            editToggleBtn.addEventListener('click', () => {
                editBox.style.display = editBox.style.display === 'none' ? '' : 'none';
            });

            editBox.querySelector('.swi-ce-save')?.addEventListener('click', async () => {
                const cards = getCardsStore();
                cards[key] = {
                    hash: getEntryContentHash(entry),
                    category: editBox.querySelector('.swi-ce-cat').value.trim().slice(0, 12),
                    card: editBox.querySelector('.swi-ce-card').value.trim().slice(0, 160),
                    brief: editBox.querySelector('.swi-ce-brief').value.trim().slice(0, 360),
                    triggerWhen: editBox.querySelector('.swi-ce-trig').value.trim().slice(0, 120),
                    source: 'manual',
                    updatedAt: Date.now(),
                };
                l2Cache.clear();
                await saveSettings();
                notifyToast('success', `已保存「${title}」的名片`);
                renderCardsTab();
            });

            cardEl.appendChild(head);
            cardEl.appendChild(body);
            cardEl.appendChild(editBox);
            listEl.appendChild(cardEl);
        }
    } catch (err) {
        listEl.innerHTML = `<div class="swi-diag-empty">加载名片失败：${escapeHtml(err?.message || err)}</div>`;
    }
}

// ---------- Prompt Segments Tab (shujuku style + Explicit Save) ----------

function updateSavePromptsButtonState() {
    const lbl = activePopupRoot?.querySelector('#swi-save-prompts-label');
    if (lbl) lbl.textContent = promptsDirty ? '保存提示词 *' : '保存提示词';
}

function renderPromptSegmentsList() {
    if (!activePopupRoot) return;
    const list = activePopupRoot.querySelector('#swi-seg-list');
    if (!list) return;

    const s = getSettings();
    const segs = s.promptSegments;

    if (!Array.isArray(segs) || segs.length === 0) {
        list.innerHTML = '<li class="swi-prompt-segs__empty">暂无提示词段落，点击上方或下方按钮添加第一段。</li>';
        return;
    }

    list.innerHTML = '';
    segs.forEach((seg, idx) => {
        const li = document.createElement('li');
        li.className = 'swi-prompt-segs__item';
        if (seg.enabled === false) li.classList.add('is-disabled');

        const head = document.createElement('header');
        head.className = 'swi-prompt-segs__item-head';

        const idxSpan = document.createElement('span');
        idxSpan.className = 'swi-prompt-segs__index';
        idxSpan.textContent = `#${idx + 1}`;
        head.appendChild(idxSpan);

        const enLabel = document.createElement('label');
        enLabel.className = 'checkbox_label margin0 swi-prompt-segs__enable';
        const enChk = document.createElement('input');
        enChk.type = 'checkbox';
        enChk.checked = seg.enabled !== false;
        enChk.addEventListener('change', () => {
            seg.enabled = enChk.checked;
            li.classList.toggle('is-disabled', !seg.enabled);
            promptsDirty = true;
            updateSavePromptsButtonState();
        });
        const enTxt = document.createElement('span');
        enTxt.textContent = '启用';
        enLabel.appendChild(enChk);
        enLabel.appendChild(enTxt);
        head.appendChild(enLabel);

        const roleSel = document.createElement('select');
        roleSel.className = 'text_pole swi-prompt-segs__role';
        roleSel.innerHTML = `<option value="SYSTEM">SYSTEM</option><option value="USER">USER</option><option value="ASSISTANT">ASSISTANT</option>`;
        roleSel.value = seg.role || 'USER';
        roleSel.addEventListener('change', () => {
            seg.role = roleSel.value;
            promptsDirty = true;
            updateSavePromptsButtonState();
        });
        head.appendChild(roleSel);

        const actions = document.createElement('div');
        actions.className = 'swi-prompt-segs__actions';

        const upBtn = document.createElement('div');
        upBtn.className = 'menu_button menu_button_icon swi-seg-act' + (idx === 0 ? ' disabled' : '');
        upBtn.title = '上移一段';
        upBtn.innerHTML = '<i class="fa-solid fa-arrow-up"></i>';
        upBtn.addEventListener('click', () => {
            if (idx <= 0) return;
            [segs[idx - 1], segs[idx]] = [segs[idx], segs[idx - 1]];
            promptsDirty = true;
            updateSavePromptsButtonState();
            renderPromptSegmentsList();
        });

        const downBtn = document.createElement('div');
        downBtn.className = 'menu_button menu_button_icon swi-seg-act' + (idx === segs.length - 1 ? ' disabled' : '');
        downBtn.title = '下移一段';
        downBtn.innerHTML = '<i class="fa-solid fa-arrow-down"></i>';
        downBtn.addEventListener('click', () => {
            if (idx >= segs.length - 1) return;
            [segs[idx + 1], segs[idx]] = [segs[idx], segs[idx + 1]];
            promptsDirty = true;
            updateSavePromptsButtonState();
            renderPromptSegmentsList();
        });

        const delBtn = document.createElement('div');
        delBtn.className = 'menu_button menu_button_icon swi-seg-act';
        delBtn.title = '删除该段落';
        delBtn.innerHTML = '<i class="fa-solid fa-trash-can"></i>';
        delBtn.addEventListener('click', () => {
            segs.splice(idx, 1);
            promptsDirty = true;
            updateSavePromptsButtonState();
            renderPromptSegmentsList();
        });

        actions.appendChild(upBtn);
        actions.appendChild(downBtn);
        actions.appendChild(delBtn);
        head.appendChild(actions);

        const ta = document.createElement('textarea');
        ta.className = 'text_pole swi-prompt-segs__textarea';
        ta.rows = Math.max(3, Math.min(9, String(seg.content || '').split('\n').length + 1));
        ta.placeholder = '输入该段提示词内容（支持 {{db_state}}、{{context}}、{{catalog}}、{{max_results}}、{{max_brief}}）…';
        ta.value = seg.content || '';
        ta.addEventListener('input', () => {
            seg.content = ta.value;
            promptsDirty = true;
            updateSavePromptsButtonState();
        });

        li.appendChild(head);
        li.appendChild(ta);
        list.appendChild(li);
    });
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
    if (activeTab === 'prompts') renderPromptSegmentsList();
    else if (activeTab === 'cards') renderCardsTab();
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

    setVal('#swi-mode', s.mode || 'hybrid');
    setVal('#swi-char-override', eff.override || 'inherit');
    const charNameEl = root.querySelector('#swi-cur-char-name');
    if (charNameEl) charNameEl.textContent = getCurrentCharName();
    const charSel = root.querySelector('#swi-char-override');
    if (charSel) charSel.disabled = !eff.charKey;

    setChecked('#swi-inject-green-index', s.injectGreenIndex !== false);
    setChecked('#swi-roster-graph-dynamic', s.rosterGraphDynamic !== false);
    setChecked('#swi-use-db-context', s.useDatabaseContext !== false);
    setChecked('#swi-tiered-injection', s.tieredInjection !== false);

    setVal('#swi-green-index-pos', s.greenIndexPosition || 'after');
    setVal('#swi-green-index-max', String(s.greenIndexMaxItems ?? 35));
    setVal('#swi-green-index-chars', String(s.greenIndexChars ?? 48));
    setVal('#swi-green-index-depth', String(s.greenIndexDepth ?? 4));
    setVal('#swi-green-index-header', s.greenIndexHeader ?? DEFAULT_GREEN_INDEX_HEADER);
    const depthWrap = root.querySelector('#swi-roster-depth-wrap');
    if (depthWrap) depthWrap.style.display = (s.greenIndexPosition === 'depth') ? '' : 'none';

    setChecked('#swi-use-main-api', s.useMainApi);
    setChecked('#swi-disable-thinking', s.disableThinking !== false);
    const customBox = root.querySelector('#swi-custom-api-box');
    if (customBox) customBox.style.display = s.useMainApi ? 'none' : '';

    setVal('#swi-api-url', s.apiUrl || '');
    setVal('#swi-api-key', s.apiKey || '');
    setVal('#swi-model', s.model || '');
    setVal('#swi-max-recall', String(s.maxRecallEntries ?? 6));
    setVal('#swi-max-brief', String(s.maxBriefEntries ?? 4));
    setVal('#swi-brief-chars', String(s.briefMaxChars ?? 160));
    setVal('#swi-sticky-rounds', String(s.autoStickyRounds ?? 2));
    setVal('#swi-context-depth', String(s.contextDepth ?? 4));
    setVal('#swi-timeout', String(s.timeoutMs ?? 6500));
    setVal('#swi-temperature', String(s.temperature ?? 0.1));
    setVal('#swi-max-tokens', String(s.maxTokens ?? 512));
    setChecked('#swi-acu-protect', s.acuProtect);
    setVal('#swi-acu-prefixes', s.acuProtectPrefixes ?? DEFAULT_ACU_PREFIXES);

    if (cachedFetchedModels.length > 0) populateModelDropdown(cachedFetchedModels);
    updateSavePromptsButtonState();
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

function renderPopupDiagnostics() {
    if (!activePopupRoot) return;
    const box = activePopupRoot.querySelector('#swi-diagnostics-box');
    if (!box) return;

    if (!lastDiagnostics) {
        box.innerHTML = '<div class="swi-diag-empty">尚未触发世界书扫描。点击上方「测试当前聊天召回」或正常发消息即可查看本轮命中、图谱与轻索引详情。</div>';
        return;
    }

    const d = lastDiagnostics;
    const items = Array.isArray(d.activatedItems) ? d.activatedItems : [];
    const fullCnt = items.filter((x) => x.source === 'ai' || x.source === 'l1_key' || x.source === 'sticky').length;
    const briefCnt = d.briefCount ?? items.filter((x) => x.source === 'ai_brief' || x.source === 'graph_brief' || x.source === 'l1_brief').length;
    const protectedCnt = (d.acuCount ?? 0) + (d.blueCount ?? 0);

    const summary = !d.active
        ? `老模式（ST 原生） · 共注入 ${d.totalActivated} 条 · ${d.timestamp}`
        : `${d.testMode ? '[测试] ' : ''}${MODE_LABELS[d.mode] || d.mode}`
            + (d.l2Used ? (d.l2Cached ? ' · 缓存命中' : ` · ${d.l2Model}`) : '')
            + (d.dryRunSkippedL2 ? ' · 预览仅跑L1' : '')
            + ` · ${d.elapsedMs}ms · ${d.timestamp}`;

    const extras = [];
    if (d.dbState) extras.push(`数据库只读联动: ${d.dbState.length} 字`);
    if (d.graph) extras.push(`关系图谱: ${d.eligibleCount ?? 0} 节点 / ${d.graph.edgeCount ?? 0} 边`);

    let html = `<div class="swi-kpi-grid">
        <div class="swi-kpi"><div class="swi-kpi__v">${protectedCnt}</div><div class="swi-kpi__k">ACU+蓝灯</div></div>
        <div class="swi-kpi is-bright"><div class="swi-kpi__v">${fullCnt}</div><div class="swi-kpi__k">全文命中</div></div>
        <div class="swi-kpi"><div class="swi-kpi__v">${briefCnt}</div><div class="swi-kpi__k">精华摘要</div></div>
        <div class="swi-kpi"><div class="swi-kpi__v">${d.rosterCount ?? 0}</div><div class="swi-kpi__k">轻索引</div></div>
    </div>`;

    html += `<div class="swi-diag-meta">${escapeHtml(summary)}${extras.length ? '<br>' + escapeHtml(extras.join(' · ')) : ''}</div>`;

    if (d.fallbackUsed && d.fallbackReason) {
        html += `<div class="swi-diag-warn"><i class="fa-solid fa-triangle-exclamation"></i> ${escapeHtml(d.fallbackReason)}</div>`;
    } else if (d.fallbackReason && d.eligibleCount === 0) {
        html += `<div class="swi-diag-empty">${escapeHtml(d.fallbackReason)}</div>`;
    }

    if (items.length === 0) {
        html += `<div class="swi-diag-empty">本轮未命中任何全文或摘要条目。</div>`;
    } else {
        html += `<div class="swi-diag-list">`;
        for (const it of items) {
            const info = SOURCE_LABELS[it.source] || SOURCE_LABELS.native;
            const meta = it.score > 0
                ? `<span class="swi-diag-score">${it.score}分${it.matchedKeys?.length ? ' · ' + escapeHtml(it.matchedKeys.slice(0, 2).join(',')) : ''}</span>`
                : '';
            html += `<div class="swi-diag-row">
                <span class="swi-tag ${info.cls}">${info.text}</span>
                <span class="swi-diag-name" title="${escapeHtml(it.world)}">${escapeHtml(it.title)}</span>
                ${meta}
            </div>`;
        }
        html += `</div>`;
    }

    if (d.briefPreview) {
        html += `<details class="swi-raw"><summary>查看注入的精华摘要 brief（${d.briefCount} 条 · ${d.briefChars} 字）</summary><pre>${escapeHtml(d.briefPreview)}</pre></details>`;
    }
    if (d.rosterPreview) {
        const capInfo = d.rosterTotalUnactivated > d.rosterCount ? ` / 共 ${d.rosterTotalUnactivated} 条图谱精选` : '';
        html += `<details class="swi-raw"><summary>查看注入的绿灯轻索引 index（${d.rosterCount} 条${capInfo} · ${d.rosterChars} 字）</summary><pre>${escapeHtml(d.rosterPreview)}</pre></details>`;
    }
    if (d.rawReply) {
        html += `<details class="swi-raw"><summary>查看小模型原始回复</summary><pre>${escapeHtml(d.rawReply)}</pre></details>`;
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
    if (box) box.innerHTML = '<div class="swi-diag-empty"><i class="fa-solid fa-spinner fa-spin"></i> 正在对当前聊天与世界书执行前瞻分级召回测试…</div>';

    try {
        const sortedEntries = await getSortedEntries();
        const plan = await runSmartRecallPlan({
            sortedEntries,
            chat: [],
            isDryRun: false,
            globalScanData: { trigger: 'normal' },
            timedEffects: null,
            forceL2: true,
            bypassCache: true,
            testMode: true,
        });
        if (plan.fallbackUsed) {
            notifyToast('warning', `测试完成（已回退 L1）：${plan.fallbackReason}`);
        } else {
            notifyToast('success', `测试完成：全文 ${plan.selectedKeys.size} 条 · 摘要 ${plan.briefKeys.size} 条 (${plan.elapsedMs}ms)`);
        }
    } catch (err) {
        notifyToast('error', `测试异常：${err?.message || err}`);
    }
}

function bindPopupEvents(root) {
    root.querySelector('#swi-test-recall-btn')?.addEventListener('click', () => handleTestRecall());

    root.querySelector('#swi-clear-sticky-btn')?.addEventListener('click', () => {
        const chatId = getCurrentChatId() || '__default__';
        chatStickyState.delete(String(chatId));
        l2Cache.clear();
        notifyToast('info', '已清空当前聊天的自动黏性与路由缓存。');
    });

    root.querySelectorAll('.swi-segbar__btn').forEach((el) => {
        el.addEventListener('click', () => switchModalTab(el.dataset.tab));
    });

    // Cards tab actions
    root.querySelector('#swi-cards-search')?.addEventListener('input', (e) => {
        cardsSearchQuery = String(e.target.value || '');
        renderCardsTab();
    });

    root.querySelector('#swi-compile-cards-btn')?.addEventListener('click', async () => {
        const btn = root.querySelector('#swi-compile-cards-btn');
        const summaryEl = root.querySelector('#swi-cards-summary');
        if (btn) btn.classList.add('disabled');
        try {
            const entries = await getSortedEntries();
            const green = entries.filter((e) => !e.disable && !e.constant && !isProtectedDatabaseEntry(e));
            const res = await compileEntriesToCards(green, {
                forceAll: false,
                onProgress: (done, total) => {
                    if (summaryEl) summaryEl.textContent = `正在分批预编译名片 (${done}/${total})…`;
                },
            });
            if (res.ok) {
                notifyToast('success', `名片编译完成：新编译 ${res.compiled} 条，跳过已缓存 ${res.skipped} 条`);
            } else {
                notifyToast('warning', `编译异常：${res.error || '请检查模型配置'}（成功 ${res.compiled} 条）`);
            }
        } finally {
            if (btn) btn.classList.remove('disabled');
            renderCardsTab();
        }
    });

    root.querySelector('#swi-export-cards-btn')?.addEventListener('click', () => {
        const data = JSON.stringify(getCardsStore(), null, 2);
        const blob = new Blob([data], { type: 'application/json' });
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
            let count = 0;
            for (const [k, v] of Object.entries(parsed)) {
                if (v && typeof v === 'object' && v.card) {
                    store[k] = v;
                    count++;
                }
            }
            l2Cache.clear();
            await saveSettings();
            notifyToast('success', `已导入 ${count} 条世界书名片`);
            renderCardsTab();
        } catch (err) {
            notifyToast('error', `导入失败：${err?.message || err}`);
        } finally {
            importFileInput.value = '';
        }
    });

    root.querySelector('#swi-clear-cards-btn')?.addEventListener('click', async () => {
        extension_settings[CARDS_KEY] = {};
        l2Cache.clear();
        await saveSettings();
        notifyToast('info', '已清空名片缓存');
        renderCardsTab();
    });

    // Prompts tab actions
    root.querySelectorAll('.swi-var-chip').forEach((chip) => {
        chip.addEventListener('click', () => {
            const val = chip.dataset.var || '';
            if (navigator.clipboard?.writeText) {
                navigator.clipboard.writeText(val).then(() => notifyToast('info', `已复制 ${val}`)).catch(() => {});
            }
        });
    });

    root.querySelector('#swi-seg-add-top')?.addEventListener('click', () => {
        getSettings().promptSegments.unshift({ role: 'SYSTEM', enabled: true, content: '' });
        promptsDirty = true;
        updateSavePromptsButtonState();
        renderPromptSegmentsList();
    });

    root.querySelector('#swi-seg-add-bottom')?.addEventListener('click', () => {
        getSettings().promptSegments.push({ role: 'USER', enabled: true, content: '' });
        promptsDirty = true;
        updateSavePromptsButtonState();
        renderPromptSegmentsList();
    });

    root.querySelector('#swi-save-prompts')?.addEventListener('click', async () => {
        const btn = root.querySelector('#swi-save-prompts');
        if (btn) btn.classList.add('disabled');
        try {
            l2Cache.clear();
            await saveSettings();
            promptsDirty = false;
            updateSavePromptsButtonState();
            notifyToast('success', '提示词已保存并立即生效');
        } catch (err) {
            notifyToast('error', `保存失败：${err?.message || err}`);
        } finally {
            if (btn) btn.classList.remove('disabled');
        }
    });

    root.querySelector('#swi-reset-prompts')?.addEventListener('click', async () => {
        const s = getSettings();
        s.promptSegments = createDefaultPromptSegments();
        s.systemPrompt = DEFAULT_SYSTEM_PROMPT;
        s.userPromptTemplate = DEFAULT_USER_PROMPT_TEMPLATE;
        l2Cache.clear();
        promptsDirty = false;
        updateSavePromptsButtonState();
        renderPromptSegmentsList();
        await saveSettings();
        notifyToast('info', '已恢复并保存默认前瞻分级提示词段落');
    });

    // Strategy & Model bindings
    root.querySelector('#swi-mode')?.addEventListener('change', (e) => {
        getSettings().mode = e.target.value;
        saveSettingsDebounced();
        syncAllSurfaces();
    });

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

    bindCheck('#swi-inject-green-index', 'injectGreenIndex', true);
    bindCheck('#swi-roster-graph-dynamic', 'rosterGraphDynamic');
    bindCheck('#swi-use-db-context', 'useDatabaseContext');
    bindCheck('#swi-tiered-injection', 'tieredInjection');
    bindCheck('#swi-use-main-api', 'useMainApi', true);
    bindCheck('#swi-disable-thinking', 'disableThinking');
    bindCheck('#swi-acu-protect', 'acuProtect');

    root.querySelector('#swi-green-index-pos')?.addEventListener('change', (e) => {
        getSettings().greenIndexPosition = e.target.value;
        saveSettingsDebounced();
        syncPopupFromSettings();
    });

    const bindInput = (sel, key, transform = (v) => v, resync = false) => {
        root.querySelector(sel)?.addEventListener('input', (e) => {
            getSettings()[key] = transform(e.target.value);
            saveSettingsDebounced();
            if (resync) syncAllSurfaces();
        });
    };

    bindInput('#swi-green-index-max', 'greenIndexMaxItems', (v) => Math.max(5, Math.min(200, parseInt(v, 10) || 35)));
    bindInput('#swi-green-index-chars', 'greenIndexChars', (v) => Math.max(12, Math.min(160, parseInt(v, 10) || 48)));
    bindInput('#swi-green-index-depth', 'greenIndexDepth', (v) => Math.max(0, Math.min(20, parseInt(v, 10) || 4)));
    bindInput('#swi-green-index-header', 'greenIndexHeader', (v) => String(v));

    bindInput('#swi-api-url', 'apiUrl', (v) => String(v).trim());
    bindInput('#swi-api-key', 'apiKey', (v) => String(v).trim());
    bindInput('#swi-model', 'model', (v) => String(v).trim(), true);
    bindInput('#swi-max-recall', 'maxRecallEntries', (v) => Math.max(1, Math.min(30, parseInt(v, 10) || 6)));
    bindInput('#swi-max-brief', 'maxBriefEntries', (v) => Math.max(0, Math.min(20, parseInt(v, 10) || 4)));
    bindInput('#swi-brief-chars', 'briefMaxChars', (v) => Math.max(80, Math.min(300, parseInt(v, 10) || 160)));
    bindInput('#swi-sticky-rounds', 'autoStickyRounds', (v) => Math.max(0, Math.min(10, parseInt(v, 10) || 0)));
    bindInput('#swi-context-depth', 'contextDepth', (v) => Math.max(1, Math.min(12, parseInt(v, 10) || 4)));
    bindInput('#swi-timeout', 'timeoutMs', (v) => Math.max(1500, Math.min(20000, parseInt(v, 10) || 6500)));
    bindInput('#swi-temperature', 'temperature', (v) => {
        const n = parseFloat(v);
        return Number.isFinite(n) ? Math.max(0, Math.min(1.5, n)) : 0.1;
    });
    bindInput('#swi-max-tokens', 'maxTokens', (v) => Math.max(64, Math.min(2048, parseInt(v, 10) || 512)));
    bindInput('#swi-acu-prefixes', 'acuProtectPrefixes', (v) => String(v));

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
        pendingInterceptorPlan = null;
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
