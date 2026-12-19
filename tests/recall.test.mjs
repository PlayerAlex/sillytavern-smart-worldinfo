import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRecallIndex, recall } from '../recall.js';

const docs = [
    ['林霜', ['船长', '阿霜'], '雪港渡船的驾驶员，常年携带白瓷罗盘，左腕系着红丝带。'],
    ['叶舟', ['船长'], '经营黑沙码头，随身携带古铜怀表。'],
    ['铁匠', [], '铁匠家经营着工具修理铺。'],
    ['白夜', [], '白夜住在南山。'],
    ['白夜城', [], '坐落山顶，南临长河。'],
    ['旧物', [], '海蚀洞的石壁上镶嵌着裂纹铜镜，镜背刻有鲸鱼图案。'],
    ['Ann', ['ANN-3'], ''],
].map(([title, keys, content]) => ({ title, key: title, keys, content }));
const index = buildRecallIndex(docs, () => null);
const query = (...messages) => recall(index, messages.map(text => ({ text }))).hits;

test('longest entity wins, including normalized full-width Latin words', () => {
    assert.deepEqual([...query('我们到了白夜城').keys()], ['白夜城']);
    assert.equal(query('请找ＡＮＮ。').get('Ann').reason, 'title');
    assert.equal(query('Joanne').size, 0);
});

test('shared alias alone stays distant, one distinct four-character clue disambiguates it', () => {
    assert.equal(query('船长').get('林霜').heat < 30, true);
    const hits = query('船长的那块古铜怀表呢？');
    assert.ok(hits.get('叶舟').heat >= 70);
    assert.ok(hits.get('林霜').heat < 30);
    assert.deepEqual(hits.get('叶舟').matchedKeys, ['船长', '古铜怀表']);
});

test('local body evidence can recall an unkeyed record without counting overlapping words twice', () => {
    assert.ok(query('海蚀洞那面裂纹铜镜，背后是鲸鱼图案吗？').get('旧物').heat >= 70);
    assert.ok(query('白瓷罗盘').get('林霜').heat >= 30);
    assert.equal(query('那个驾驶员').size, 0);
    assert.equal(query('驾驶员驾驶员').size, 0);
    assert.equal(query('<!-- 阿霜 --><think>白夜城</think>好。').size, 0);
});

test('short follow-up can recover a unique recent focus, small talk and topic shifts cannot', () => {
    assert.ok(query('她呢？','阿霜来了').get('林霜').heat >= 70);
    assert.ok(query('她呢？','风在吹','阿霜来了').get('林霜').heat >= 70);
    assert.ok(query('嗯','阿霜来了').get('林霜').heat < 30);
    assert.ok(query('他和叶舟呢','阿霜来了').get('林霜').heat < 70);
    assert.ok([...query('她呢？','林霜和叶舟在谈话').values()].every(x => x.heat < 70));
    assert.deepEqual(query('她呢？','阿霜来了'), query('她呢？','阿霜来了'));
});

test('high document frequency, repeated terms and ambiguous database mentions do not imply presence', () => {
    const books = docs.map(d => ({ ...d, content: d.content + '港口码头的木制栈桥。' }));
    const common = buildRecallIndex(books, () => null);
    const { hits, present } = recall(common, [{text: '港口码头的木制栈桥'}], '船长，阿霜');
    assert.equal(hits.size, 0);
    assert.deepEqual([...present], ['林霜']);
});

test('case-sensitive names cannot come back as lowercase lexical hits, explicit substring matching is preserved', () => {
    const idx = buildRecallIndex([
        { key: 'a', title: 'Red Moon', keys: [], sensitive: true, content: 'Rose Quartz' },
        { key: 'b', title: 'Ann', keys: [], whole: false },
    ], () => null);
    assert.equal(recall(idx, [{text: 'red moon or rose quartz'}]).hits.size, 0);
    assert.equal(recall(idx, [{text: 'Red Moon'}]).hits.get('a').reason, 'title');
    assert.equal(recall(idx, [{text: 'Joanne'}]).hits.get('b').reason, 'title');
});
