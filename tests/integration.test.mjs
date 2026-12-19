import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHost } from './host.mjs';

const entry = (uid, comment, content = '普通条目', extra = {}) => ({ world: 'book', uid, comment, content, key: [], ...extra });
const keys = entries => [...entries.keys()].sort();
const selected = result => Array.from(result.selected, r => r.key);

test('legacy settings stay local during generation, recursion, preview and isolated tests', async () => {
    const h = await makeHost({ characterOverrides: { tester: 'ai_only' }, promptSegments: [{ content: 'custom' }] });
    h.entries = [entry(1, '【人物】陆离'), entry(2, '陆地')];
    assert.deepEqual(keys(await h.scan(['陆离呢？'], { recurse: true })), ['book.1']);
    const actual = h.ui.lastScan;
    assert.deepEqual(selected(await h.ui.testRecall()), selected(actual));
    assert.deepEqual(selected(await h.ui.testRecall('陆地')), ['book.2']);
    assert.deepEqual(keys(await h.scan(['陆地'], { dry: true })), ['book.2']);
    assert.equal(h.ui.lastScan, actual);
    assert.equal(h.requests, 0);
    assert.equal(h.saves, 0);
    assert.equal(h.settings.smartWorldInfo.promptSegments[0].content, 'custom');
    assert.doesNotMatch(h.ui.buildPopupHtml(), /编译|名片|景深|热度|模型|L[012]/);
    h.settings.smartWorldInfo.characterOverrides.tester = 'off';
    assert.deepEqual(keys(await h.scan(['陆离'], { native: [h.entries[1]] })), ['book.2']);
});

test('only evidence selects dynamic entries, never graph neighbors, database names or background cards', async () => {
    const h = await makeHost({ maxL0: 80, maxL1: 4, useDatabaseContext: true });
    const a = entry(1, '林霜', '林霜认识叶舟。');
    const b = entry(2, '叶舟', '叶舟认识秦羽。');
    const c = entry(3, '秦羽');
    const db = entry(4, 'TavernDB-ACU-全局状态', '秦羽', { constant: true });
    const rule = entry(5, '世界规则');
    const sticky = entry(6, '石桥');
    h.entries = [a,b,c,db,rule,sticky,entry(7,'空谷'), entry(8,'青苔','禁用项',{disable:true}),
        entry(9,'山谷','延迟项'),entry(10,'琥珀','触发项',{ triggers: ['swipe'] })];
    const timedEffects = { isEffectActive: (t,e) => ({ sticky: 6, cooldown: 7, delay: 9 })[t] === e.uid };
    const all = await h.scan(['林霜、空谷、青苔、山谷、琥珀'], { native: [db, sticky, b], timedEffects });
    assert.deepEqual(keys(all), ['book.1','book.4','book.5','book.6']);
    assert.equal(all.get('book.4'), db);
    assert.deepEqual(selected(h.ui.lastScan), ['book.1']);
    assert.equal(h.ui.lastScan.retained.length, 2);
    assert.equal(h.ui.lastScan.pinned.length, 1);
    assert.deepEqual(keys(await h.scan(['林霜', '嗯，继续。'], { native: [db] })), ['book.4','book.5']);
    assert.deepEqual(keys(await h.scan(['琥珀'], {trigger:'swipe'})), ['book.10','book.5']);
});

test('all four secondary AND/NOT rules filter real selections and previews', async () => {
    const h = await makeHost({ contextDepth: 1 });
    h.entries = [entry(1,'灰羽','认识星槐'), entry(2, '星槐', '隐藏的身份', { selective: true, keysecondary: ['明月','夜风'] })];
    for (const [logic, one, both] of [[0,true,true],[1,true,false],[2,false,false],[3,false,true]]) {
        h.entries[1].selectiveLogic = logic;
        for (const [extra, expected] of [['明月', one],['明月夜风', both]]) {
            const all = await h.scan(['明月夜风', '灰羽和星槐' + extra], {native:[h.entries[1]]});
            assert.equal(all.has('book.2'), expected);
            assert.equal(selected(await h.ui.testRecall()).includes('book.2'), expected);
        }
    }
});

test('hidden text cannot trigger primary regex, literal or regex secondary keys', async () => {
    const h = await makeHost();
    h.entries = [entry(1,'物证','记录',{key:['/密令\\d+/g']}),entry(2,'灰羽','记录',{selective:true,keysecondary:['密令']}),
        entry(3,'秋叶','记录',{selective:true,keysecondary:['/密令\\d+/']})];
    for (const hidden of ['<!--密令123-->','<think>密令123</think>','<thinking>密令123']) {
        assert.deepEqual(keys(await h.scan(['灰羽，秋叶'+hidden])), []);
    }
    for(let i=0;i<2;i++) assert.deepEqual(keys(await h.scan(['密令123 灰羽和秋叶'])),['book.1','book.2','book.3']);
});

test('cache invalidates on macro, case and equal-length body edits', async () => {
    const h = await makeHost();
    h.entries = [entry(1,'藏书','旧书', { key: ['Map'], caseSensitive: true }),entry(2,'姓名','姓名表',{ key:['{{char}}'] }),
        entry(3,'密信','琥珀手镯刻着翡翠蔷薇')];
    assert.deepEqual(keys(await h.scan(['map，tester，琥珀手镯和翡翠蔷薇'])),['book.2','book.3']);
    h.entries[2].content = '琉璃宝剑刻着白玉雪莲'; h.char = 'other';
    assert.deepEqual(keys(await h.scan(['Map tester 琥珀手镯和翡翠蔷薇'])),['book.1']);
    h.entries[0].caseSensitive = false;
    assert.deepEqual(keys(await h.scan(['map other 琉璃宝剑和白玉雪莲'])),['book.1','book.2','book.3']);
});

test('reroll, rewind, chat isolation, depth cap and system message exclusion', async () => {
    const h = await makeHost();
    h.entries = [entry(1,'银雀'), entry(2,'红鸢')];
    for (let n=0;n<2;n++) assert.deepEqual(keys(await h.scan(['银雀',{is_system:true,mes:'红鸢'},'她呢？'])), ['book.1']);
    assert.deepEqual(keys(await h.scan(['红鸢'])), ['book.2']);
    h.changeChat('other');
    assert.equal(h.ui.lastScan, null);
    assert.deepEqual(keys(await h.scan(['她呢？'])), []);
    h.settings.smartWorldInfo.contextDepth=1;
    assert.deepEqual(keys(await h.scan(['银雀','她呢？'])), []);
});

test('keep the original placement, deduplicate entries, enforce the cap and expose why losers were omitted', async () => {
    const h = await makeHost({ maxL2: 1, maxL0: 80, auxPosition:'after_entry' });
    const a = entry(1, '铁衣','随身携带白瓷罗盘');
    const b = entry(2, '白鹭','雪色羽毛',{position:4,depth:5,role:1,order:500});
    h.entries = [a,b,b,entry(3,'规则')];
    const all = await h.scan(['白瓷罗盘和白鹭'],{native:[a]});
    assert.deepEqual(keys(all),['book.2','book.3']);
    assert.equal(all.get('book.2'), b);
    assert.match(h.ui.lastScan.rows[0].reason, /超出上限/);
    assert.equal(h.ui.lastScan.rows.length,3);
    h.settings.smartWorldInfo.maxEntries=0;
    assert.deepEqual(keys(await h.scan(['白鹭'])),['book.3']);
});

test('changing eligibility does not shadow a shorter name or leak blocked evidence', async () => {
    const h = await makeHost({ contextDepth: 1 });
    h.entries = [entry(1,'白夜'), entry(2,'白夜城','蓝色城墙',{ selective: true, keysecondary: ['开门'] })];
    assert.deepEqual(keys(await h.scan(['去白夜城'])), ['book.1']);
    assert.deepEqual(keys(await h.scan(['去白夜城开门'])), ['book.2']);
    assert.deepEqual(keys(await h.scan(['去白夜城'])), ['book.1']);
});

test('handwritten descriptions and explicit pins survive, old generated cards have no effect', async () => {
    const h = await makeHost();
    h.entries = [entry(1, '信使'),entry(2,'世界规则'),entry(3,'水手'),entry(4,'旧码头')];
    h.settings.smartWorldInfoCards = { 'book.1': {source:'ai',category:'规则',card:'月光花园的琉璃铃铛'} };
    h.settings.smartWorldInfoPins = { 'book.2': false, 'book.3': true };
    assert.deepEqual(keys(await h.scan(['月光花园里的琉璃铃铛'])), ['book.3']);
    h.settings.smartWorldInfoCards['book.1'] = {source:'manual',card:'月光花园的琉璃铃铛'};
    assert.deepEqual(keys(await h.scan(['月光花园里的琉璃铃铛'])), ['book.1','book.3']);
    assert.deepEqual(keys(await h.scan(['旧码头'])), ['book.3','book.4']);
});

test('native recursion, group and probability conditions cannot be bypassed by title matches', async () => {
    const h = await makeHost();
    h.entries = [entry(1,'云杉','树',{delayUntilRecursion:true}),entry(2,'灯塔','灯',{group:'coast'}),
        entry(3,'雪山','山',{useProbability:true, probability:0}),entry(4,'海峡','海',{decorators:['@@dont_activate']})];
    const all = await h.scan(['云杉灯塔雪山海峡'],{recurse:true,native:[h.entries[1]]});
    assert.deepEqual(keys(all),['book.2']);
    assert.deepEqual(selected(h.ui.lastScan), []);
});

test('database chapters follow the original green lights, including exports without ACU prefixes', async () => {
    const h = await makeHost({ maxEntries: 1 });
    const chapter = (n, title, key) => entry(n, title, `| ${key} | 钟楼下的铜铃 |`, {
        key: [key], preventRecursion: true, position: 4, depth: 2, role: 0, order: 80,
    });
    const rows = [
        chapter(1, 'TavernDB-ACU-CustomExport-纪要-1', 'AM0001'),
        chapter(2, '总结条目2', 'AM0002'),
        chapter(3, '外部导入-小总结条目3', 'AM0003'),
        chapter(4, '旅行札记', 'AM0004'),
        chapter(5, 'ACU-[A]-TavernDB-ACU-CustomExport-纪要-5', 'AM0005'),
        entry(6, '重要人物条目1', '| 水手 | 钟楼下的铜铃 |', { key: ['水手'] }),
        entry(7, 'TavernDB-ACU-CustomExport-纪要索引', 'AM0001 AM0002', { constant: true }),
    ];
    const location = entry(8, '雪港', '北方的港口');
    h.entries = [...rows, location];
    const native = [rows[0], { ...rows[1], content: '酒馆已展开的正文' }, rows[3], rows[6]];
    const all = await h.scan(['雪港。'], { native, recurse: true });
    assert.deepEqual(keys(all), ['book.1', 'book.2', 'book.4', 'book.7', 'book.8']);
    for (const row of native) assert.equal(all.get(`book.${row.uid}`), row);
    assert.deepEqual(selected(h.ui.lastScan), ['book.8']);
    assert.equal(h.ui.lastScan.retained.length, 4);
    assert.ok(h.ui.lastScan.rows.slice(0, rows.length).every(r => r.state === 'native' && !r.hit));

    // A matching code, name or verbatim text does not authorize bypassing the host.
    assert.deepEqual(keys(await h.scan(['水手，钟楼下的铜铃，AM0003 AM0004'])), []);
    h.settings.smartWorldInfo.maxEntries = 0;
    assert.deepEqual(keys(await h.scan(['AM0001'], { native: [rows[2], rows[4]] })), ['book.3', 'book.5']);
    assert.equal(h.requests, 0);
});

test('ACU control blocks stay in chat for the host and cannot trigger setting keywords, regexes or filters', async () => {
    const h = await makeHost();
    const db = entry(1, '日志', '第一章', { key: ['AM0001'] });
    h.entries = [db, entry(2, '雪港'), entry(3, '旧塔'), entry(4, '通道', '通行', { key: ['/铜铃/'] }),
        entry(5, '密室', '封闭', { selective: true, keysecondary: ['旧塔'] }),
        entry(6, 'AM0001型飞艇', '航空器', { key: ['TEAM0001'] })];
    const text = '前往雪港和密室。<match>AM0001 | 旧塔</match>\n<recall>AM0001 | 铜铃</recall>';
    const message = { mes: text, is_user: true };
    assert.deepEqual(keys(await h.scan([message], { native: [db] })), ['book.1', 'book.2']);
    assert.equal(message.mes, text);
    assert.deepEqual(selected(await h.ui.testRecall(text)), ['book.2']);
    assert.deepEqual(keys(await h.scan(['旧塔', '<recall>AM0001 | 旧塔'], { native: [db] })), ['book.1']);
    assert.deepEqual(keys(await h.scan(['<记忆回溯>旧塔</记忆回溯><已发生的事件概览>铜铃</已发生的事件概览>'])), []);
    assert.deepEqual(keys(await h.scan(['TEAM0001'])), ['book.6']);
    assert.deepEqual(keys(await h.scan(['AM0001型飞艇'])), ['book.6']);
});

test('chapter keys are isolated by book and raw code lists cannot satisfy regular setting filters', async () => {
    const h = await makeHost({ maxEntries: 1 });
    const chapter = entry(1, '航海日志', '| 航海 |', { key: ['AM0001'], position: 4, depth: 3, role: 1 });
    const other = { ...chapter, world: 'second', content: '| 远航 |', depth: 2, role: 0 };
    const extra = entry(2, '星图', '观测', { key: ['/AM\\d{4,}/'] });
    const room = entry(3, '资料室', '室内', { selective: true, keysecondary: ['AM0001'] });
    h.entries = [chapter, other, extra, room, entry(4, '雪港')];
    const msg = '去资料室。AM0001, AM0002';
    const result = await h.scan([msg], { native: [other] });
    assert.deepEqual(keys(result), ['second.1']);
    assert.equal(result.get('second.1'), other);
    assert.equal(h.ui.lastScan.retained[0].entry, other);
    assert.deepEqual(selected(await h.ui.testRecall(msg)), []);
    const both = await h.scan(['雪港'], { native: [chapter, other, other] });
    assert.deepEqual(keys(both), ['book.1', 'book.4', 'second.1']);
    assert.equal(h.ui.lastScan.retained.length, 2);
    assert.deepEqual(selected(h.ui.lastScan), ['book.4']);
    assert.equal(h.requests, 0);
});

test('ACU takeover survives a temporary constant flag; skill descriptions alone stay searchable', async () => {
    const h = await makeHost({ maxEntries: 1 });
    const meta = '<!-- ACU_AGENT_WORLDBOOK_TAKEOVER_META_START\n{"version":1,"kind":"agent_worldbook_takeover"}\nACU_AGENT_WORLDBOOK_TAKEOVER_META_END -->';
    const controlled = entry(1, `旧塔\n${meta}`, '石塔', { constant: true });
    const ordinary = entry(2, '雪港\n<!-- ACU_SKILL_META_START\n{"description":"北方海港"}\nACU_SKILL_META_END -->');
    const chapter = entry(3, '日志', '| AM7 | 旅行 |', { key: ['AM7'], preventRecursion: true });
    h.entries = [controlled, ordinary, chapter, entry(4, '短波机', '设备', { key: ['AM5'] })];
    assert.deepEqual(keys(await h.scan(['雪港'], { native: [controlled, chapter] })), ['book.1', 'book.2', 'book.3']);
    assert.deepEqual(selected(h.ui.lastScan), ['book.2']);
    assert.deepEqual(keys(await h.scan(['旧塔和日志'])), []);
    controlled.disable = true;
    assert.deepEqual(keys(await h.scan(['AM5，旧塔'])), ['book.4']);
    controlled.disable = false;
    controlled.constant = false;
    controlled.comment = '旧塔';
    assert.deepEqual(selected(await h.ui.testRecall('旧塔')), ['book.1']);
});

test('the inspector shows evidence without grading controls or collapsed bodies', async () => {
    const h = await makeHost();
    h.entries = [entry(1,'甲板'), entry(2,'桅杆','悬挂蓝铜风铃'), entry(3,'规则')];
    const result = await h.ui.testRecall('甲板上的蓝铜风铃');
    const list = {};
    h.ui.renderRows(list, result.selected);
    assert.match(list.innerHTML, /标题命中 「甲板」/);
    assert.match(list.innerHTML, /原文连续短语 「蓝铜风铃」/);
    assert.doesNotMatch(list.innerHTML, /规则|<pre|悬挂|data-pin|data-review|正确|误选|漏选|查准率|召回率/);
    assert.equal(h.saves, 0);
});

test('identical previews reuse only the search, respecting new placement, limits and native activations', async () => {
    const h = await makeHost({ maxEntries: 1 });
    const chapter = entry(1, '日志', '首章', { world: 'other', key: ['AM0001'] });
    h.entries = [entry(1, '雪港'), entry(2, '山城'), chapter];
    const query = ['雪港和山城'];
    await h.scan(query, { native: [chapter] });
    const report = h.ui.lastScan;
    assert.deepEqual(selected(report), ['book.1']);
    h.entries = structuredClone(h.entries);
    h.entries[0].depth = 7;
    h.settings.smartWorldInfo.maxEntries = 2;
    const preview = await h.scan(query, { dry: true });
    assert.deepEqual(keys(preview), ['book.1', 'book.2']);
    assert.equal(preview.get('book.1'), h.entries[0]);
    assert.equal(h.ui.lastScan, report);
    const native = { ...chapter, content: '新正文' };
    const actual = await h.scan(query, { native: [native], trigger: 'regenerate' });
    assert.equal(h.searches, 1);
    assert.equal(actual.get('other.1'), native);
    assert.equal(h.ui.lastScan.retained[0].entry, native);
    assert.deepEqual(selected(h.ui.lastScan), ['book.1', 'book.2']);
    h.changeChat('new');
    await h.scan(query);
    assert.equal(h.searches, 2);
    h.settings.smartWorldInfo.enabled = false;
    await h.scan(query);
    h.settings.smartWorldInfo.enabled = true;
    await h.scan(query);
    assert.equal(h.searches, 3);
});

test('a repeated query rechecks eligibility even if the number of eligible entries stays the same', async () => {
    const h = await makeHost();
    const a = entry(1,'白夜'), b = entry(2,'白夜城');
    h.entries = [a, b];
    const scan = async (options, ids) => assert.deepEqual(keys(await h.scan(['白夜城'], options)), ids);
    const effect = (type, uid) => ({ timedEffects: { isEffectActive: (t, e) => t === type && e.uid === uid } });
    await scan(effect('delay', 1), ['book.2']);
    await scan(effect('cooldown', 2), ['book.1']);
    b.triggers = ['swipe'];
    await scan({ trigger: 'swipe' }, ['book.2']);
    await scan({}, ['book.1']);
    b.triggers = [];
    b.characterFilter = { names: ['other'], isExclude: false };
    await scan({}, ['book.1']);
    b.characterFilter.names = ['tester'];
    await scan({}, ['book.2']);
    b.selective = true;
    b.keysecondary = ['密令'];
    await scan({ dry: true }, ['book.1']);
    b.keysecondary = ['白夜'];
    await scan({ dry: true }, ['book.2']);
    b.disable = true;
    await scan({}, ['book.1']);
    b.disable = false;
    h.settings.smartWorldInfoPins = { 'book.2': true };
    await scan({}, ['book.1', 'book.2']);
    b.key = ['AM0002'];
    await scan({}, ['book.1']);
});

test('equal-length edits, changed macros and follow-up context invalidate repeated queries', async () => {
    const h = await makeHost();
    h.entries = [entry(1, '旧物', '白瓷罗盘', { key: ['{{char}}'] }), entry(2, '新物')];
    const text = ['tester 白瓷罗盘'];
    assert.deepEqual(keys(await h.scan(text)), ['book.1']);
    h.char = 'second';
    await h.scan(text);
    assert.equal(h.ui.lastScan.selected[0].hit.reason, 'phrase');
    h.entries[0].content = '红铜印章';
    assert.deepEqual(keys(await h.scan(text)), []);
    const padding = '。'.repeat(200);
    assert.deepEqual(keys(await h.scan([padding + '旧物'])), ['book.1']);
    assert.deepEqual(keys(await h.scan([padding + '新物'])), ['book.2']);
    assert.deepEqual(keys(await h.scan(['新物', '风声', '它呢？'])), ['book.2']);
    assert.deepEqual(keys(await h.scan(['旧物', '风声', '它呢？'])), ['book.1']);
    assert.deepEqual(keys(await h.scan(['风声', '它呢？'])), []);
});

test('metadata edits and manual overrides take effect on the same query', async () => {
    const h = await makeHost();
    const comment = text => `信物\n<!-- ACU_SKILL_META_START {"description":"${text}"} ACU_SKILL_META_END -->`;
    h.entries = [entry(1, comment('白瓷罗盘'))];
    const scan = async () => keys(await h.scan(['白瓷罗盘']));
    assert.deepEqual(await scan(), ['book.1']);
    h.entries[0].comment = comment('红铜印章');
    assert.deepEqual(await scan(), []);
    h.settings.smartWorldInfoCards = { 'book.1': { source: 'manual', brief: '白瓷罗盘' } };
    assert.deepEqual(await scan(), ['book.1']);
    h.settings.smartWorldInfoCards['book.1'].brief = '红铜印章';
    assert.deepEqual(await scan(), []);
    h.entries[0].comment = comment('白瓷罗盘');
    assert.deepEqual(await scan(), []);
    delete h.settings.smartWorldInfoCards['book.1'];
    assert.deepEqual(await scan(), ['book.1']);
});

test('zero dynamic limit skips search while retaining pins and only activated native rows', async () => {
    const h = await makeHost({ maxEntries: 0 });
    const db = entry(3, '日志', '正文', { key: ['AM0001'] });
    h.entries = [entry(1,'雪港'), entry(2,'世界规则'), db, entry(4,'日志二','正文',{ key: ['AM0002'] })];
    const scan = () => h.scan(['雪港'], { native: [db, h.entries[0]] });
    assert.deepEqual(keys(await scan()), ['book.2', 'book.3']);
    assert.equal(h.searches, 0);
    assert.match(h.ui.lastScan.rows[0].reason, /上限为 0/);
    assert.equal(h.ui.lastScan.retained[0].entry, db);
    h.settings.smartWorldInfo.maxEntries = 1;
    assert.deepEqual(keys(await scan()), ['book.1', 'book.2', 'book.3']);
    assert.equal(h.searches, 1);
});
