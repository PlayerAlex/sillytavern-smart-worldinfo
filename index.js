// Smart World Info 4.1. The generation hook and the inspector share one selection.
import {
    eventSource, event_types, saveSettingsDebounced, substituteParams, getCurrentChatId, this_chid,
} from '/script.js';
import { extension_settings, getContext } from '/scripts/extensions.js';
import {
    getSortedEntries, parseRegexFromString, world_info_case_sensitive, world_info_match_whole_words,
    world_info_logic as WI_LOGIC,
} from '/scripts/world-info.js';
import { GENERATION_TYPE_TRIGGERS } from '/scripts/constants.js';
import { getTagKeyForEntity } from '/scripts/tags.js';
import { escapeHtml, getCharaFilename } from '/scripts/utils.js';
import { Popup, POPUP_TYPE } from '/scripts/popup.js';
import { buildRecallIndex, matchesLiteral, recall, visibleText } from './recall.js';

const SETTINGS_KEY = 'smartWorldInfo';
const DEFAULT_PINNED = '世界观, 世界法则, 世界规则, 规则, 法则, 地点, 地图, 地理, 场景, 概览, 历法, 常识, 背景, 总纲, 系统, 文风, 写作, 指南, 规范, 禁忌, 指令, 协议, 动态指导, 脉络, 截断, 功能, 主角, <user>, {{user}}, username';
const DEFAULT_ACU = 'TavernDB-ACU, ACU-, 导演规划表, ReadableDataTable, WrapperStart, WrapperEnd';
const splitList = raw => String(raw).toLowerCase().split(/[,，\n]/).map(x => x.trim()).filter(Boolean);
const clamp = (n, min, max, fallback) => Number.isFinite(Number(n)) ? Math.max(min, Math.min(max, Math.trunc(n))) : fallback;
const entryKey = entry => `${entry.world}.${entry.uid}`;
const cleanTitle = entry => String(entry.comment || '').replace(/<!--[\s\S]*?-->/g, '').trim().split(/\r?\n/)[0].trim();
const titleOf = entry => cleanTitle(entry) || String(entry.key?.[0] || `#${entry.uid}`);
const display = text => escapeHtml(String(text ?? ''));
let cachedRecall = null;
let pendingScan = null;
let lastScan = null;
let panel = null;

function settings() {
    // Preserve old fields for rollback. Reading settings does not write user data.
    const raw = extension_settings[SETTINGS_KEY] ?? extension_settings.asakuraSmartWI ?? {};
    const charKey = getCharaFilename() || '';
    const override = charKey && raw.characterOverrides?.[charKey];
    const forced = ['l1', 'hybrid', 'ai_only', 'on'].includes(override);
    return {
        raw, charKey, override: forced || override === 'off',
        enabled: forced || (override !== 'off' && raw.enabled !== false),
        limit: clamp(raw.maxEntries ?? raw.maxL2 ?? raw.maxRecallEntries, 0, 30, 6),
        depth: clamp(raw.contextDepth, 1, 12, 4),
        pinned: splitList(raw.pinnedKeywords ?? DEFAULT_PINNED),
        categories: splitList(raw.pinnedCategories ?? '世界观, 规则, 地点, 系统'),
        protected: raw.acuProtect === false ? null : splitList(raw.acuProtectPrefixes ?? DEFAULT_ACU),
    };
}

function saveOptions(changes) {
    extension_settings[SETTINGS_KEY] = { ...settings().raw, ...changes };
    saveSettingsDebounced();
    syncStrip();
}

function fixedReason(entry, title, s) {
    if (entry.decorators?.includes('@@activate')) return '强制激活';
    const key = entryKey(entry);
    const pin = extension_settings.smartWorldInfoPins?.[key];
    if (pin === true) return '手动常驻';
    if (pin === false) return '';
    const body = String(entry.content || '').trim();
    if (body && body.length <= 120 && (/^<\/?[\w\-\u3400-\u9fff\s="'/:.]+>$/.test(body)
        || /(?:^|[\s_·\-【(（])(?:头|尾|start|end|header|footer|wrapper)[】)）]?$/i.test(title))) return '结构标签';
    const card = extension_settings.smartWorldInfoCards?.[key];
    if (card?.source === 'manual' && s.categories.some(cat => card.category?.toLowerCase().includes(cat))) return '手写分类常驻';
    const word = s.pinned.find(kw => title.toLowerCase().includes(kw));
    if (word) return `常驻标题词「${word}」`;
    if (s.raw.inheritLegacyConstant && entry.constant) return '沿用酒馆常驻';
    return '';
}

function blockedReason(entry, s, trigger, timed) {
    if (entry.decorators?.includes('@@dont_activate')) return '禁止激活';
    if (entry.triggers?.length && !entry.triggers.includes(trigger)) return '生成类型不符';
    const filter = entry.characterFilter;
    if (filter?.names?.length && filter.names.includes(s.charKey) === Boolean(filter.isExclude)) return '角色不符';
    if (filter?.tags?.length) {
        const tags = getContext().tagMap?.[getTagKeyForEntity(this_chid)];
        if (Array.isArray(tags) && filter.tags.some(tag => tags.includes(tag)) === Boolean(filter.isExclude)) return '角色标签不符';
    }
    if (timed?.isEffectActive('delay', entry)) return '延迟生效中';
    if (timed?.isEffectActive('cooldown', entry)) return '冷却中';
    return '';
}

function expandKey(raw) {
    const key = String(raw || '').trim();
    return key.includes('{{') || key.includes('<') ? String(substituteParams(key) || '').trim() : key;
}

function checkSecondaryKeys(text, entry) {
    if (!entry.selective || !entry.keysecondary?.length) return true;
    const keys = entry.keysecondary.map(expandKey).filter(Boolean);
    if (!keys.length) return true;
    const match = key => {
        const regex = parseRegexFromString(key);
        return regex ? regex.test(text) : matchesLiteral(text, key, entry.caseSensitive ?? world_info_case_sensitive,
            entry.matchWholeWords ?? world_info_match_whole_words);
    };
    switch (entry.selectiveLogic) {
        case WI_LOGIC.NOT_ANY: return !keys.some(match);
        case WI_LOGIC.NOT_ALL: return !keys.every(match);
        case WI_LOGIC.AND_ALL: return keys.every(match);
        default: return keys.some(match);
    }
}

function entryDescription(entry) {
    const card = extension_settings.smartWorldInfoCards?.[entryKey(entry)];
    if (card?.source === 'manual') return [card.card, card.brief].filter(Boolean).join('\n');
    const meta = entry.comment?.match(/<!--\s*ACU_SKILL_META_START\s*([\s\S]*?)\s*ACU_SKILL_META_END\s*-->/i);
    if (!meta) return '';
    try { return String(JSON.parse(meta[1]).description || ''); }
    catch { return ''; } // Malformed optional metadata does not invalidate the book.
}

function getRecallIndex(rows) {
    // The host clones entries on each scan. Reuse only an identical corpus, including
    // resolved macros, equal-length edits and matching flags. Eligibility is per turn.
    const documents = rows.map(({ entry, key }) => {
        const title = cleanTitle(entry).replace(/^(?:【[^】]{1,8}】|\[[^\]]{1,8}\]|(?:人物|角色|物品|势力|事件)\s*[:：])\s*(?=\S)/, '')
            .replace(/^[\[\(【《「『（\s]+|[\]\)】》」』）\s]+$/g, '').trim();
        return { key, title: title.length <= 48 ? title : '', keys: (entry.key || []).map(expandKey).filter(Boolean),
            description: entryDescription(entry), content: String(entry.content || ''),
            sensitive: entry.caseSensitive ?? world_info_case_sensitive,
            whole: entry.matchWholeWords ?? (world_info_match_whole_words || undefined) };
    });
    const unchanged = cachedRecall?.documents.length === documents.length && documents.every((doc, i) => {
        const prev = cachedRecall.documents[i];
        return doc.key === prev.key && doc.title === prev.title && doc.content === prev.content
            && doc.description === prev.description && doc.sensitive === prev.sensitive && doc.whole === prev.whole
            && doc.keys.length === prev.keys.length && doc.keys.every((key, j) => key === prev.keys[j]);
    });
    if (!unchanged) cachedRecall = { documents, index: buildRecallIndex(documents, parseRegexFromString) };
    return cachedRecall.index;
}

// ACU can rename exports and temporarily turn an agent-selected row into a
// constant. A skill description alone does not imply that ACU owns the row.
function isDatabaseEntry(entry, title, prefixes) {
    if (!prefixes) return false;
    const lower = title.toLowerCase();
    return prefixes.some(prefix => lower.includes(prefix))
        || /^(?:ACU-\[[^\]]+\]-)?(?:外部导入-)?(?:小?总结条目|重要人物条目)\d+$/i.test(title)
        || /<!--\s*ACU_AGENT_WORLDBOOK_TAKEOVER_META_START\b/.test(entry.comment)
        || entry.key?.some(raw => {
            const key = String(raw).trim();
            return /^AM\d{4,}$/i.test(key)
                || (/^AM\d{1,3}$/i.test(key) && entry.preventRecursion && /^\s*\|/.test(entry.content));
        });
}

function settingText(text) {
    // Only clean our lookup copy. ST must still scan the original codes and
    // extension prompts, including those absent from the intercepted chat.
    const source = String(text ?? '')
        .replace(/<(recall|match|记忆回溯|已发生的事件概览)(?=[\s>])[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
        .replace(/(?<![\p{L}\p{N}_])AM\d{4,}(?![\p{L}\p{N}_])/giu, ' ');
    return visibleText(source);
}

function messagesFrom(chat, depth) {
    const messages = [];
    for (let i = chat.length - 1; i >= 0 && messages.length < depth; i--) {
        if (!chat[i] || chat[i].is_system || !chat[i].mes?.trim()) continue;
        // A hidden-only message must not make the preceding turn the new query.
        messages.push(settingText(chat[i].mes));
    }
    return messages;
}

const REASON = {
    title: '标题命中', keyword: '关键词命中', regex: '正则命中', resolved: '共用称呼和独有线索',
    phrase: '原文连续短语', clues: '两处相邻线索', follow: '承接追问',
    shared: '称呼有歧义', ambiguous: '追问指向不明', partial: '只有一处线索', weak: '单字或常用词',
};

function selectEntries(entries, messages, { trigger = 'normal', timed, native, source = '测试' } = {}) {
    const started = performance.now();
    const s = settings();
    const rows = [], corpus = [], candidates = [], pinned = [], retained = [];
    const eligible = new Set(), seen = new Set();
    const combined = messages.join('\n');
    for (const entry of entries) {
        if (!entry) continue;
        const key = entryKey(entry);
        if (seen.has(key)) continue;
        seen.add(key);
        const title = titleOf(entry);
        const row = { key, title, entry, index: rows.length, state: 'skipped', reason: '未找到独立线索' };
        rows.push(row);
        // Native effects and database rows never enter the recall corpus or its metrics.
        const protectedEntry = isDatabaseEntry(entry, title, s.protected);
        if (entry.disable && !protectedEntry) { row.reason = '已禁用'; continue; }
        const sticky = !protectedEntry && timed?.isEffectActive('sticky', entry);
        const nativeRule = entry.delayUntilRecursion ? '延迟到递归' : entry.group?.trim() ? '酒馆分组'
            : entry.useProbability && entry.probability < 100 ? '酒馆概率规则' : '';
        if (protectedEntry || sticky || nativeRule) {
            row.state = 'native';
            row.reason = protectedEntry ? '数据库保护' : sticky ? '酒馆持续激活' : nativeRule;
            if (native?.has(key)) {
                row.entry = native.get(key);
                retained.push(row);
            }
            continue;
        }
        const blocked = blockedReason(entry, s, trigger, timed);
        const fixed = fixedReason(entry, title, s);
        if (fixed) {
            row.reason = blocked || fixed;
            if (!blocked) { row.state = 'pinned'; pinned.push(row); }
            continue;
        }
        corpus.push(row);
        if (blocked) row.reason = blocked;
        else if (!checkSecondaryKeys(combined, entry)) row.reason = '副关键词条件不满足';
        else if (!entry.content?.trim()) row.reason = '正文为空';
        else eligible.add(key);
    }
    if (eligible.size && messages[0]) {
        const hits = recall(getRecallIndex(corpus), messages, eligible);
        for (const row of corpus) {
            const hit = hits.get(row.key);
            if (!hit) continue;
            row.hit = hit;
            row.reason = REASON[hit.reason];
            if (hit.priority) candidates.push(row);
        }
    }
    // Stable ties keep the world book order. The limit is a ceiling, never a quota.
    candidates.sort((a, b) => b.hit.priority - a.hit.priority || b.hit.score - a.hit.score);
    const selected = candidates.slice(0, s.limit);
    for (const row of selected) row.state = 'selected';
    for (const row of candidates.slice(s.limit)) row.reason = `超出上限 · ${row.reason}`;
    return { rows, selected, pinned, retained, limit: s.limit, source, chatId: getCurrentChatId(),
        query: messages[0]?.length > 160 ? messages[0].slice(0, 160) + '…' : messages[0] || '', elapsed: Math.round(performance.now() - started) };
}

function smartWorldInfoInterceptor(chat, _size, _abort, type) {
    const s = settings();
    pendingScan = s.enabled ? { chatId: getCurrentChatId(), time: Date.now(),
        messages: messagesFrom(chat, s.depth), trigger: GENERATION_TYPE_TRIGGERS.includes(type) ? type : 'normal' } : null;
}
globalThis.smartWorldInfoInterceptor = smartWorldInfoInterceptor;

function onWorldInfoScanDone(args) {
    if (!(args?.activated?.entries instanceof Map) || !args.sortedEntries || args.state?.next) return;
    const pending = pendingScan;
    pendingScan = null;
    const s = settings();
    if (!s.enabled) return;
    const live = pending && pending.chatId === getCurrentChatId() && Date.now() - pending.time < 30000;
    const native = args.activated.entries;
    // Decide once on the final pass, after native recursion. Keep original entry
    // objects and positions. A preview never replaces the last generation report.
    const result = selectEntries(args.sortedEntries, live ? pending.messages : messagesFrom(getContext().chat || [], s.depth), {
        trigger: live ? pending.trigger : 'normal', timed: args.timedEffects, native, source: live ? '上次生成' : '预览',
    });
    for (const row of result.rows) {
        if (row.state === 'skipped') native.delete(row.key);
        if ((row.state === 'selected' || row.state === 'pinned') && !native.has(row.key)) native.set(row.key, row.entry);
    }
    if (live) {
        lastScan = result;
        syncStrip();
        if (panel?.testing) panel.root.querySelector('#swi-last').disabled = false;
        else if (panel) showResult(result);
    }
}

async function testRecall(input = '') {
    const chatId = getCurrentChatId();
    const entries = await getSortedEntries();
    if (chatId !== getCurrentChatId()) return null;
    const single = input.trim();
    const messages = single ? [settingText(single)] : messagesFrom(getContext().chat || [], settings().depth);
    return selectEntries(entries, messages, { source: single ? '单句测试' : '当前对话测试' });
}

// The review belongs to the displayed result only. It never feeds back into ranking.
function reviewSummary(result, labels, checkedMisses = false) {
    const chosen = result.selected.length;
    const counts = { correct: 0, wrong: 0, missed: 0 };
    for (const value of labels.values()) counts[value]++;
    const checked = counts.correct + counts.wrong;
    let summary = `已核对 ${checked}/${chosen} · 已标漏选 ${counts.missed}`;
    if (checked === chosen) {
        if (chosen) summary += ` · 查准率 ${counts.correct}/${chosen}（${Math.round(100 * counts.correct / chosen)}%）`;
        const expected = counts.correct + counts.missed;
        if (checkedMisses && expected) summary += ` · 按当前标注召回率 ${counts.correct}/${expected}（${Math.round(100 * counts.correct / expected)}%）`;
    }
    return summary;
}

function buildPopupHtml() {
    return `<section id="smart-wi-modal">
        <header><strong>世界书召回</strong><span>本地匹配 · v4.1</span></header>
        <div class="swi-query">
            <textarea id="swi-query" class="text_pole" rows="2" aria-label="测试句子" placeholder="输入一句话单独测试，留空则用当前对话"></textarea>
            <div class="swi-actions">
                <button type="button" id="swi-run">测试当前对话</button>
                <button type="button" id="swi-last">查看上次生成</button>
                <small id="swi-status" role="status"></small>
            </div>
        </div>
        <div id="swi-results"></div>
        <details id="swi-options"><summary>召回设置</summary>
            <div class="swi-options">
                <label>每轮最多选几条 <input id="swi-limit" type="number" min="0" max="30" step="1" class="text_pole"></label>
                <label>副关键词扫描条数 <input id="swi-depth" type="number" min="1" max="12" step="1" class="text_pole"></label>
                <small>只匹配最新消息。追问最多回看两条，扫描条数设为 1 时不回看。上限设为 0 时只保留常驻和酒馆接管的条目。</small>
                <label for="swi-fixed">标题含这些词时常驻，可用逗号分隔</label>
                <textarea id="swi-fixed" class="text_pole" rows="2"></textarea>
                <small>设置变更从下一次测试或生成起生效。测试不会发送消息，也不会改变上次生成记录。</small>
            </div>
        </details>
    </section>`;
}

function renderRows(target, rows) {
    const { labels } = panel;
    const pins = extension_settings.smartWorldInfoPins || {};
    target.innerHTML = rows.map(row => {
        const i = row.index;
        const { entry, hit, state } = row;
        const codes = row.reason === '数据库保护' ? entry.key?.filter(key => /^AM\d+$/i.test(String(key).trim())) : null;
        const evidence = hit ? `${hit.depth ? `前 ${hit.depth} 条 · ` : ''}${hit.words.map(word => `「${word}」`).join(' + ')}`
            : codes?.length ? `· 编号 ${codes.join('、')}` : '';
        const current = labels.get(row.key);
        const button = (action, name) => `<button type="button" data-review="${action}" aria-pressed="${current === action}">${name}</button>`;
        const review = state === 'selected' ? button('correct', '正确') + button('wrong', '误选')
            : state === 'skipped' && !entry.disable ? button('missed', '漏选') : '';
        const pin = pins[row.key];
        const canPin = state !== 'native' && !entry.disable && !entry.decorators?.includes('@@activate');
        const description = entryDescription(entry);
        return `<article class="swi-item" data-row="${i}">
            <details><summary><b>${display(row.title)}</b> <small>${display(entry.world)} #${display(entry.uid)}</small></summary>
                ${canPin ? `<label>处理方式 <select data-pin class="text_pole">
                    <option value="auto">按常驻规则</option><option value="pin" ${pin === true ? 'selected' : ''}>始终常驻</option>
                    <option value="dynamic" ${pin === false ? 'selected' : ''}>参与召回</option></select></label>` : ''}
                ${entry.key?.length ? `<p>关键词 · ${display(entry.key.join('、'))}</p>` : ''}
                ${description ? `<p>描述 · ${display(description)}</p>` : ''}
                <pre>${display(entry.content || '正文为空')}</pre>
            </details>
            <div class="swi-proof">${display(row.reason)} ${display(evidence)}</div>
            ${review ? `<div class="swi-review">${review}</div>` : ''}
        </article>`;
    }).join('') || '<small>没有符合条件的条目。</small>';
}

function explainEmpty(result) {
    if (!result.limit) return '当前召回上限为 0。';
    if (!result.query) return '输入一句话试试，或在聊天中发送消息后查看。';
    const ambiguous = result.rows.find(row => row.hit?.reason === 'ambiguous');
    if (ambiguous) return `前 ${ambiguous.hit.depth} 条消息里有多个可能的对象。试着补充名字或特征。`;
    const shared = result.rows.find(row => row.hit?.reason === 'shared');
    if (shared) return `多条记录共用「${shared.hit.words[0]}」。补充一个独有特征可以区分它们。`;
    const partial = result.rows.find(row => row.hit?.reason === 'partial');
    if (partial) return `只找到「${partial.hit.words[0]}」等零散线索。点「查漏选」查看候选。`;
    return '没有足够证据，未选入动态条目。';
}

function renderSearch(showAll = false) {
    const { root, result } = panel;
    const term = root.querySelector('#swi-search').value.trim().toLowerCase();
    const matches = result.rows.filter(row => row.state === 'skipped' && (!term ||
        [row.title, row.entry.world, row.entry.uid, ...(row.entry.key || [])].some(x => String(x).toLowerCase().includes(term))));
    matches.sort((a, b) => Number(!!b.hit) - Number(!!a.hit));
    const visible = showAll ? matches : matches.slice(0, 40);
    root.querySelector('#swi-count').textContent = `显示 ${visible.length} / ${matches.length} 条`;
    root.querySelector('#swi-more').hidden = visible.length === matches.length;
    renderRows(root.querySelector('#swi-omitted'), visible);
}

function showResult(result) {
    const { root } = panel;
    panel.result = result;
    panel.labels = new Map();
    panel.testing = result !== lastScan;
    root.querySelector('#swi-last').disabled = !lastScan || !panel.testing;
    const box = root.querySelector('#swi-results');
    const hasDatabase = result.rows.some(r => r.reason === '数据库保护');
    const dbCount = result.retained.filter(r => r.reason === '数据库保护').length;
    const database = hasDatabase ? `<span class="swi-db-count">（含数据库 ${dbCount} 条）</span>` : '';
    const extras = [...result.pinned, ...result.retained];
    box.innerHTML = `
        <div class="swi-source"><strong>${result.source} · 选中 ${result.selected.length} 条设定</strong><small>上限 ${result.limit} · ${result.elapsed} ms</small></div>
        <p class="swi-input">${display(result.query || '暂无可匹配的消息')}</p>
        ${panel.testing ? '<small>本地试算，实际生成还会检查冷却、延迟和触发类型。</small>' : ''}
        <div id="swi-selected"></div>
        <div id="swi-stats" aria-live="polite">${reviewSummary(result, panel.labels)}</div>
        <small>点标题看原文。标完选中项看查准率，核对完漏选看召回率。关闭或切换结果会清空标注。</small>
        <details id="swi-find"><summary>查漏选 · 搜索未选条目</summary>
            <input class="text_pole" type="search" id="swi-search" aria-label="查找未选条目" placeholder="按标题、关键词、书名或编号查找">
            <label class="swi-done"><input type="checkbox" id="swi-done">已核对全部漏选</label>
            <small id="swi-count"></small> <button type="button" id="swi-more" hidden>显示全部</button>
            <div id="swi-omitted"></div>
        </details>
        <details id="swi-other"><summary>常驻 ${result.pinned.length} 条${panel.testing ? '' : ` · 酒馆保留 ${result.retained.length} 条${database}`}</summary>
            <small>下列条目不占动态设定名额，也不计入查准率和召回率。${panel.testing ? '单独测试不模拟数据库绿灯，请在上次生成中核对。' : '酒馆保留项只列出本次扫描已激活的条目。'}</small>
            <div id="swi-extras"></div>
        </details>`;
    const list = box.querySelector('#swi-selected');
    if (result.selected.length) renderRows(list, result.selected);
    else list.innerHTML = `<p class="swi-empty">${display(explainEmpty(result))}</p>`;
    box.querySelector('#swi-search').addEventListener('input', () => renderSearch());
    box.querySelector('#swi-more').onclick = () => renderSearch(true);
    box.querySelector('#swi-find').addEventListener('toggle', e => { if (e.target.open && panel?.result === result) renderSearch(); });
    box.querySelector('#swi-other').addEventListener('toggle', e => {
        if (e.target.open && panel?.result === result) renderRows(box.querySelector('#swi-extras'), extras);
    });
}

async function runTest() {
    const view = panel;
    const request = ++view.request;
    const status = view.root.querySelector('#swi-status');
    status.textContent = '正在读取世界书…';
    try {
        const result = await testRecall(view.root.querySelector('#swi-query').value);
        if (panel !== view || request !== view.request || !result) return;
        status.textContent = '';
        showResult(result);
    } catch (error) {
        if (panel === view && request === view.request) status.textContent = `测试失败，结果未更新。${error.message}`;
    }
}

function openPanel() {
    if (panel) return;
    const wrapper = document.createElement('div');
    wrapper.innerHTML = buildPopupHtml();
    const root = wrapper.firstElementChild;
    panel = { root, request: 0 };
    const q = selector => root.querySelector(selector);
    const s = settings();
    q('#swi-limit').value = s.limit;
    q('#swi-depth').value = s.depth;
    q('#swi-fixed').value = s.raw.pinnedKeywords ?? DEFAULT_PINNED;
    q('#swi-query').oninput = e => { q('#swi-run').textContent = e.target.value.trim() ? '单句测试' : '测试当前对话'; };
    q('#swi-run').onclick = runTest;
    q('#swi-last').onclick = () => {
        panel.request++;
        q('#swi-status').textContent = '';
        if (lastScan) showResult(lastScan);
    };
    q('#swi-last').disabled = true;
    q('#swi-results').addEventListener('click', e => {
        const button = e.target.closest('[data-review]');
        if (!button) return;
        const article = button.closest('[data-row]');
        const { result, labels } = panel;
        const row = result.rows[article.dataset.row];
        const label = button.dataset.review;
        if (labels.get(row.key) === label) labels.delete(row.key);
        else labels.set(row.key, label);
        for (const btn of article.querySelectorAll('[data-review]')) btn.setAttribute('aria-pressed', String(labels.get(row.key) === btn.dataset.review));
        if (label === 'missed') q('#swi-done').checked = false;
        q('#swi-stats').textContent = reviewSummary(result, labels, q('#swi-done').checked);
    });
    root.addEventListener('change', e => {
        const control = e.target;
        if (control.id === 'swi-done') {
            q('#swi-stats').textContent = reviewSummary(panel.result, panel.labels, control.checked);
            return;
        }
        if (control.matches('[data-pin]')) {
            const row = panel.result.rows[control.closest('[data-row]').dataset.row];
            const pins = extension_settings.smartWorldInfoPins ??= {};
            if (control.value === 'auto') delete pins[row.key];
            else pins[row.key] = control.value === 'pin';
            saveSettingsDebounced();
        } else if (control.id === 'swi-fixed') saveOptions({ pinnedKeywords: control.value });
        else if (control.id === 'swi-limit' || control.id === 'swi-depth') {
            const isLimit = control.id === 'swi-limit';
            const n = clamp(control.valueAsNumber, Number(control.min), Number(control.max), isLimit ? settings().limit : settings().depth);
            control.value = n;
            saveOptions({ [isLimit ? 'maxEntries' : 'contextDepth']: n });
        } else return;
        q('#swi-status').textContent = '已更新，下次匹配生效';
    });
    const popup = new Popup(root, POPUP_TYPE.DISPLAY, '', {
        wide: true, leftAlign: true, allowVerticalScrolling: true, onClose: () => { panel = null; },
    });
    popup.show();
    if (lastScan) showResult(lastScan);
    else runTest();
}

function syncStrip() {
    const strip = document.getElementById('smart-wi-strip');
    if (!strip) return;
    const s = settings();
    strip.querySelector('input').checked = s.enabled;
    strip.querySelector('small').textContent = !s.enabled ? '酒馆原生' : lastScan ? `上次选中 ${lastScan.selected.length} 条` : '本地算法';
}

function mountStrip() {
    const holder = document.getElementById('wi-holder');
    if (!holder) return;
    if (!document.getElementById('smart-wi-strip')) {
        const strip = document.createElement('div');
        strip.id = 'smart-wi-strip';
        strip.innerHTML = `<label class="checkbox_label"><input type="checkbox" id="swi-wi-quick-toggle">智能召回</label>
            <small></small><button type="button" class="menu_button" id="swi-open">查看召回</button>`;
        strip.querySelector('input').onchange = e => {
            const s = settings();
            const enabled = e.target.checked;
            if (s.override) saveOptions({ characterOverrides: { ...s.raw.characterOverrides, [s.charKey]: enabled ? 'on' : 'off' } });
            else saveOptions({ enabled });
            pendingScan = null;
            lastScan = null;
            syncStrip();
        };
        strip.querySelector('button').onclick = openPanel;
        holder.prepend(strip);
    }
    syncStrip();
}

jQuery(() => {
    mountStrip();
    eventSource.on(event_types.WORLDINFO_SCAN_DONE, onWorldInfoScanDone);
    eventSource.on(event_types.APP_READY, mountStrip);
    if (event_types.SETTINGS_LOADED_AFTER) eventSource.on(event_types.SETTINGS_LOADED_AFTER, mountStrip);
    eventSource.on(event_types.CHAT_CHANGED, () => {
        pendingScan = lastScan = cachedRecall = null;
        syncStrip();
        if (!panel) return;
        panel.result = null;
        panel.root.querySelector('#swi-query').value = '';
        panel.root.querySelector('#swi-run').textContent = '测试当前对话';
        panel.root.querySelector('#swi-results').replaceChildren();
        panel.root.querySelector('#swi-last').disabled = true;
        runTest();
    });
});
