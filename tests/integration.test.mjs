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

test('manual precision and recall never invent labels or count pinned entries', async () => {
    const h = await makeHost();
    h.entries = [entry(1,'甲板'),entry(2,'桅杆'),entry(3,'风帆'),entry(4,'规则')];
    const result = await h.ui.testRecall('甲板和桅杆');
    const labels = new Map([['book.1','correct']]);
    assert.doesNotMatch(h.ui.reviewSummary(result, labels), /%/);
    labels.set('book.2','wrong'); labels.set('book.3','missed');
    assert.match(h.ui.reviewSummary(result, labels), /查准率 1\/2（50%）/);
    assert.doesNotMatch(h.ui.reviewSummary(result, labels), /召回率/);
    assert.match(h.ui.reviewSummary(result, labels, true), /召回率 1\/2（50%）/);
    assert.doesNotMatch(h.ui.reviewSummary({selected: []}, new Map(), true), /%|NaN/);
});
