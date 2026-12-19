// The generation hook and the inspector share one selection.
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
    const lower = title.toLowerCase();
    const word = s.pinned.find(kw => lower.includes(kw));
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

function manualDescription(key) {
    const card = extension_settings.smartWorldInfoCards?.[key];
    return card?.source === 'manual' ? [card.card, card.brief].filter(Boolean).join('\n') : null;
}

function metadataDescription(comment) {
    const meta = comment?.match(/<!--\s*ACU_SKILL_META_START\s*([\s\S]*?)\s*ACU_SKILL_META_END\s*-->/i);
    if (!meta) return '';
    try { return String(JSON.parse(meta[1]).description || ''); }
    catch { return ''; } // Malformed optional metadata does not invalidate the book.
}

function getRecallIndex(rows) {
    // Compare the original comments before parsing metadata. ST clones entries
    // each scan, so check full strings, resolved macros and matching flags.
    const documents = rows.map(({ entry, key }) => ({
        key, world: entry.world, comment: entry.comment, manual: manualDescription(key), content: String(entry.content || ''),
        keys: (entry.key || []).map(expandKey).filter(Boolean),
        sensitive: entry.caseSensitive ?? world_info_case_sensitive,
        whole: entry.matchWholeWords ?? (world_info_match_whole_words || undefined),
    }));
    const unchanged = cachedRecall?.documents.length === documents.length && documents.every((doc, i) => {
        const prev = cachedRecall.documents[i];
        return doc.key === prev.key && doc.comment === prev.comment && doc.content === prev.content
            && doc.manual === prev.manual && doc.sensitive === prev.sensitive && doc.whole === prev.whole
            && doc.keys.length === prev.keys.length && doc.keys.every((key, j) => key === prev.keys[j]);
    });
    if (!unchanged) {
        for (const doc of documents) {
            const title = cleanTitle(doc).replace(/^(?:【[^】]{1,8}】|\[[^\]]{1,8}\]|(?:人物|角色|物品|势力|事件)\s*[:：])\s*(?=\S)/, '')
                .replace(/^[\[\(【《「『（\s]+|[\]\)】》」』）\s]+$/g, '').trim();
            doc.title = title.length <= 48 ? title : '';
            doc.description = doc.manual ?? metadataDescription(doc.comment);
        }
        cachedRecall = { documents, index: buildRecallIndex(documents, parseRegexFromString) };
    }
    return cachedRecall;
}

function matchCorpus(rows, messages, eligible, chatId) {
    // Only the current query and at most two preceding turns can affect recall.
    // Keep one result, never the host's entry objects or native activations.
    const cache = getRecallIndex(rows);
    const query = messages.slice(0, 3);
    const prev = cache.last;
    if (prev && prev.chatId === chatId && query.length === prev.query.length
        && query.every((text, i) => text === prev.query[i]) && eligible.size === prev.eligible.size
        && rows.every(row => eligible.has(row.key) === prev.eligible.has(row.key))) return prev.hits;
    const hits = recall(cache.index, query, eligible);
    cache.last = { chatId, query, eligible, hits };
    return hits;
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
    scene: '到场与职务', door: '承接进门动作', venue: '承接上条地点', activity: '到场与人物活动', roster: '名录与人物原文一致',
    sceneTie: '同一地点有多人符合，未补选',
    shared: '称呼有歧义', ambiguous: '追问指向不明', partial: '只有一处线索', weak: '单字或常用词',
};

function selectEntries(entries, messages, { trigger = 'normal', timed, native, budget, source = '测试' } = {}) {
    const started = performance.now();
    const s = settings();
    const rows = [], corpus = [], candidates = [], pinned = [], retained = [];
    const eligible = new Set(), seen = new Set();
    const chatId = getCurrentChatId();
    let combined;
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
        if (!s.limit) {
            row.reason = blocked || '动态上限为 0，未检索';
            continue;
        }
        corpus.push(row);
        if (blocked) row.reason = blocked;
        else if (entry.selective && entry.keysecondary?.length
            && !checkSecondaryKeys(combined ??= messages.join('\n'), entry)) row.reason = '副关键词条件不满足';
        else if (!entry.content?.trim()) row.reason = '正文为空';
        else eligible.add(key);
    }
    if (eligible.size && messages[0]) {
        const hits = matchCorpus(corpus, messages, eligible, chatId);
        for (const row of corpus) {
            const hit = hits.get(row.key);
            if (!hit) continue;
            // Budget and expanded text belong to the current scan, not the search cache.
            if (budget?.overflowed && hit.priority > 0 && hit.priority < 1) {
                row.reason = '酒馆预算已满，不补选';
                continue;
            }
            row.hit = hit.label && (budget?.overflowed || native?.get(row.key)?.content?.includes(hit.label))
                ? { ...hit, label: '' } : hit;
            row.reason = REASON[hit.reason];
            if (hit.priority) candidates.push(row);
        }
    }
    // Stable ties keep the world book order. The limit is a ceiling, never a quota.
    candidates.sort((a, b) => b.hit.priority - a.hit.priority || b.hit.score - a.hit.score);
    const selected = candidates.slice(0, s.limit);
    for (const row of selected) row.state = 'selected';
    for (const row of candidates.slice(s.limit)) row.reason = `超出上限 · ${row.reason}`;
    return { rows, selected, pinned, retained, limit: s.limit, source, chatId,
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
    if (!s.enabled) {
        cachedRecall = null;
        return;
    }
    const live = pending && pending.chatId === getCurrentChatId() && Date.now() - pending.time < 30000;
    const native = args.activated.entries;
    // Decide once after native recursion. A preview never replaces the last generation report.
    const result = selectEntries(args.sortedEntries, live ? pending.messages : messagesFrom(getContext().chat || [], s.depth), {
        trigger: live ? pending.trigger : 'normal', timed: args.timedEffects, native, budget: args.budget, source: live ? '上次生成' : '预览',
    });
    for (const row of result.rows) {
        if (row.state === 'skipped') native.delete(row.key);
        if (row.state === 'selected' && row.hit.label) {
            // ST sends content, not the comment. Label only the transient copy
            // of a newly discovered profile whose title equals a literal key.
            const entry = native.get(row.key) ?? row.entry;
            native.set(row.key, { ...entry, content: `【${row.hit.label}】\n${entry.content}` });
        } else if ((row.state === 'selected' || row.state === 'pinned') && !native.has(row.key)) native.set(row.key, row.entry);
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

function buildPopupHtml() {
    return `<section id="smart-wi-modal">
        <header><strong>世界书召回</strong><span>本地匹配 · 场景试验版</span></header>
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
                <small>到场时可按职务或活动补选一人。推门或明确办事时可承接上一条的地点。追问最多回看两条，扫描条数设为 1 时不回看。上限为 0 时只保留常驻和酒馆接管的条目。</small>
                <label for="swi-fixed">标题含这些词时常驻，可用逗号分隔</label>
                <textarea id="swi-fixed" class="text_pole" rows="2"></textarea>
                <small>设置变更从下一次测试或生成起生效。测试不会发送消息，也不会改变上次生成记录。</small>
            </div>
        </details>
    </section>`;
}

function formatEvidence(hit) {
    const quote = words => words.map(word => `「${word}」`).join(' + ');
    if (!hit.proof) return display((hit.depth ? `前 ${hit.depth} 条 · ` : '') + quote(hit.words));
    const { visit, intent, profile } = hit.proof;
    const lines = hit.depth ? [`上条 · ${quote(visit)}`, `本轮 · ${quote(intent)}`]
        : [`本轮 · ${quote([...visit, ...intent])}`];
    lines.push(`设定 · ${quote(profile)}`);
    if (hit.roster) lines.push(`名录 · ${hit.roster}`);
    return '<br>' + lines.map(display).join('<br>');
}

function renderRows(target, rows) {
    target.innerHTML = rows.map(row => {
        const { entry, hit } = row;
        const codes = row.reason === '数据库保护' ? entry.key?.filter(key => /^AM\d+$/i.test(String(key).trim())) : null;
        const evidence = hit ? formatEvidence(hit) : codes?.length ? display(`· 编号 ${codes.join('、')}`) : '';
        return `<details class="swi-item" data-row="${row.index}">
            <summary><b>${display(row.title)}</b> <small>${display(entry.world)} #${display(entry.uid)}</small>
                <span class="swi-proof">${display(row.reason)}${hit?.label && row.state === 'selected' ? ` · 附姓名【${display(hit.label)}】` : ''} ${evidence}</span>
            </summary>
        </details>`;
    }).join('') || '<small>没有符合条件的条目。</small>';
}

function showEntry(details, row) {
    const { entry, state } = row;
    const pin = extension_settings.smartWorldInfoPins?.[row.key];
    const canPin = state !== 'native' && !entry.disable && !entry.decorators?.includes('@@activate');
    const description = manualDescription(row.key) ?? metadataDescription(entry.comment);
    details.insertAdjacentHTML('beforeend', `
        ${canPin ? `<label>处理方式 <select data-pin class="text_pole">
            <option value="auto">按常驻规则</option><option value="pin" ${pin === true ? 'selected' : ''}>始终常驻</option>
            <option value="dynamic" ${pin === false ? 'selected' : ''}>参与召回</option></select></label>` : ''}
        ${entry.key?.length ? `<p>关键词 · ${display(entry.key.join('、'))}</p>` : ''}
        ${description ? `<p>描述 · ${display(description)}</p>` : ''}
        <pre>${display(entry.content || '正文为空')}</pre>`);
}

function explainEmpty(result) {
    if (!result.limit) return '动态上限为 0，本轮只保留常驻和酒馆接管的条目。';
    if (!result.query) return '输入一句话试试，或在聊天中发送消息后查看。';
    if (result.rows.some(row => row.hit?.reason === 'sceneTie')) return '同一地点有多人符合。展开「未选条目」可查看共同线索。';
    const ambiguous = result.rows.find(row => row.hit?.reason === 'ambiguous');
    if (ambiguous) return `前 ${ambiguous.hit.depth} 条消息里有多个可能的对象。试着补充名字或特征。`;
    const shared = result.rows.find(row => row.hit?.reason === 'shared');
    if (shared) return `多条记录共用「${shared.hit.words[0]}」。补充一个独有特征可以区分它们。`;
    const partial = result.rows.find(row => row.hit?.reason === 'partial');
    if (partial) return `只找到「${partial.hit.words[0]}」等零散线索。展开「未选条目」可查看原因。`;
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
        ${result.selected.some(row => row.hit.proof) ? '<small>按设定补选了相关人物，是否在场由剧情决定。点条目看原文。</small>'
            : result.selected.length ? '<small>点条目查看原文和关键词。</small>' : ''}
        <details id="swi-find"><summary>未选条目</summary>
            <input class="text_pole" type="search" id="swi-search" aria-label="查找未选条目" placeholder="按标题、关键词、书名或编号查找">
            <small id="swi-count"></small> <button type="button" id="swi-more" hidden>显示全部</button>
            <div id="swi-omitted"></div>
        </details>
        <details id="swi-other"><summary>常驻 ${result.pinned.length} 条${panel.testing ? '' : ` · 酒馆保留 ${result.retained.length} 条${database}`}</summary>
            <small>下列条目不占动态名额。${panel.testing ? '单独测试不模拟数据库绿灯，请在上次生成中核对。' : '酒馆保留项只列出本次扫描已激活的条目。'}</small>
            <div id="swi-extras"></div>
        </details>`;
    const list = box.querySelector('#swi-selected');
    if (result.selected.length) renderRows(list, result.selected);
    else list.innerHTML = `<p class="swi-empty">${display(explainEmpty(result))}</p>`;
    box.querySelector('#swi-search').addEventListener('input', () => renderSearch());
    box.querySelector('#swi-more').onclick = () => renderSearch(true);
    box.querySelector('#swi-find').addEventListener('toggle', e => {
        if (e.target.open && panel?.result === result && !box.querySelector('#swi-omitted').childElementCount) renderSearch();
    });
    box.querySelector('#swi-other').addEventListener('toggle', e => {
        const list = box.querySelector('#swi-extras');
        if (e.target.open && panel?.result === result && !list.childElementCount) renderRows(list, extras);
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
    // The toggle event does not bubble. Populate each row only on its first open.
    q('#swi-results').addEventListener('toggle', e => {
        const details = e.target;
        if (!details.open || !details.matches('[data-row]') || details.childElementCount > 1) return;
        showEntry(details, panel.result.rows[details.dataset.row]);
    }, true);
    root.addEventListener('change', e => {
        const control = e.target;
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
            pendingScan = lastScan = cachedRecall = null;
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
