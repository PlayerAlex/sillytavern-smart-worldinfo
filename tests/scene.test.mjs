import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHost } from './host.mjs';

const entry = (uid, name, content, opts = {}) => ({ world: 'book', uid, comment: name, content, key: [name], ...opts });
async function setup() {
    const h = await makeHost();
    h.entries = [
        entry(1, '翠竹医馆', '有一座药柜。', { key: ['翠竹医馆', '翠竹堂'] }),
        entry(2, '白芷', '白芷是翠竹医馆的馆长。'),
        entry(3, '宋宁', '翠竹医馆的夜班医师，负责急诊。', { position: 4, depth: 5, role: 1 }),
        entry(4, '林岑', '曾任翠竹医馆的馆长，现已调离。'),
        entry(5, '周沁', '白鹿医馆的夜班医师，负责急诊。'),
        entry(6, '陶然', '翠竹医馆的常客。'),
        entry(7, '旧城', '旧城里有翠竹医馆。'),
    ];
    return h;
}
const selected = h => Array.from(h.ui.lastScan.selected, r => r.title);
const scene = h => Array.from(h.ui.lastScan.selected.filter(r => r.hit.reason === 'scene'), r => r.title);

test('arrival can find one unnamed responsible person from their own setting, without a forward link', async () => {
    const h = await setup();
    await h.scan(['我走进翠竹医馆。']);
    assert.deepEqual(selected(h), ['翠竹医馆', '白芷']);
    assert.deepEqual(scene(h), ['白芷']);
    const hit = h.ui.lastScan.selected[1].hit;
    assert.ok(hit.words.some(s=>s.includes('走进翠竹医馆')));
    assert.ok(hit.words.some(s=>s.includes('翠竹医馆的馆长')));
    await h.scan(['我走进翠竹堂。']);
    assert.deepEqual(scene(h), ['白芷']);
    h.entries[0].comment = '【地点】翠竹医馆';
    await h.scan(['我走进翠竹医馆。']);
    assert.equal(h.ui.lastScan.pinned.length, 1);
    assert.deepEqual(scene(h), ['白芷']);
});

test('duty and time narrow the choice, exact words remain inspectable, only the injected copy gets a verified name', async () => {
    const h = await setup();
    const person = h.entries[2];
    const all = await h.scan(['深夜，我来到翠竹医馆，去急诊。'],{ native:[person] });
    assert.deepEqual(scene(h), ['宋宁']);
    const delivered = all.get('book.3');
    assert.equal(person.content, '翠竹医馆的夜班医师，负责急诊。');
    assert.equal(delivered.content, '【宋宁】\n'+person.content);
    assert.deepEqual({ ...delivered, content: person.content },person);
    const out = {};
    h.ui.renderRows(out,h.ui.lastScan.selected);
    assert.match(out.innerHTML,/深夜/);assert.match(out.innerHTML,/夜班医师/);assert.match(out.innerHTML,/姓名/);
    await h.scan(['白天，我来到翠竹医馆。']);
    assert.deepEqual(scene(h), ['白芷']);
    assert.equal(h.requests, 0);assert.equal(h.saves, 0);
});

test('mention, passage, negation, plans, second-hand reports, scene cuts and unrelated places cause no staff expansion', async () => {
    const h = await setup();
    for(const text of ['翠竹医馆','我走进旧城。','我路过翠竹医馆。','我来到翠竹医馆门口。','我在翠竹医馆外面。',
        '听说他走进翠竹医馆。','听说，深夜他来到翠竹医馆。','我没有走进翠竹医馆。','我想明天走进翠竹医馆。',
        '他问：“你走进翠竹医馆了吗？”','离开翠竹医馆后，我走进白鹿书院。','我走进翠竹医馆。镜头一转，到了学校。',
        '我走进翠竹医馆分店。','我走进翠竹医馆，随后离开了。','要是我走进翠竹医馆，会发生什么？','我从翠竹医馆出来了。',
        '我走进翠竹医馆对面的书铺。','<think>我走进翠竹医馆。</think>','嗯，继续。']) {
        await h.scan([text]);assert.deepEqual(scene(h),[],text);
    }
});

test('a doorway action requires an immediate explicit threshold, never an arbitrary old mention', async () => {
    const h = await setup();
    const before = '我站在翠竹医馆门口。', action = '我推开门走进去。';
    await h.scan([before, action]);
    assert.deepEqual(selected(h), ['翠竹医馆','白芷']);
    assert.equal(h.ui.lastScan.selected[1].hit.depth,1);
    for(const lines of [['路过翠竹医馆门口。',action],[before,'风声。',action],[before,'嗯，继续。'],[before,'我推开门走进书院。'],[before,'镜头一转，我推开门走进去。'],['我听说有人站在翠竹医馆门口。',action]]) {
        await h.scan(lines);assert.deepEqual(scene(h),[],lines.join(' / '));
    }
    h.settings.smartWorldInfo.contextDepth=1;
    await h.scan([before,action]);assert.deepEqual(selected(h),[]);
});

test('two equally supported people, duplicate locations, history and relatives never break ties by book order', async () => {
    const h = await setup();const query=['我进入翠竹医馆。'];
    h.entries.push(entry(8,'葛秋','现任翠竹医馆的馆长。'));
    await h.scan(query);assert.deepEqual(scene(h),[]);
    h.entries.reverse();await h.scan(query);assert.deepEqual(scene(h),[]);
    h.entries.shift();h.entries.push(entry(9,'翠竹医馆','在另一座城。',{world:'other'}));
    await h.scan(query);assert.deepEqual(scene(h),[]);
    h.entries.pop();h.entries.reverse();
    for(const content of ['翠竹医馆的馆长，现已离职。','她的母亲是翠竹医馆的馆长。','曾经营翠竹医馆。','翠竹医馆的馆长之女。','不再经营翠竹医馆。','白芷经营翠竹医馆，后来迁往别处。','翠竹医馆的馆长。如今已经离开。','翠竹医馆的馆长，今天不在。']) {
        h.entries[1].content = content;
        await h.scan(query);assert.deepEqual(scene(h),[],content);
    }
});

test('when multiple posts exist, an exact duty can resolve a tie. Another named character is not a source of further links', async () => {
    const h = await setup();
    h.entries.push(entry(8,'林江','翠竹医馆的夜班医师，负责门诊。认识周沁。'));
    await h.scan(['夜里，我走进翠竹医馆。']);assert.deepEqual(scene(h),[]);
    await h.scan(['夜里，我走进翠竹医馆，去门诊。']);assert.deepEqual(scene(h),['林江']);
    assert.deepEqual(selected(h),['翠竹医馆','林江']);
    await h.scan(['我来找白芷。']);assert.deepEqual(selected(h),['白芷']);
});

test('caps, cooldown, secondary keys, live eligibility and same-length edits hold for scene results', async () => {
    const h = await setup();const query=['我进入翠竹医馆。'];
    await h.scan(query);assert.deepEqual(scene(h),['白芷']);
    h.settings.smartWorldInfo.maxEntries=1;
    await h.scan(query);assert.deepEqual(selected(h),['翠竹医馆']);
    h.settings.smartWorldInfo.maxEntries=6;
    await h.scan(query,{timedEffects:{isEffectActive:(t,e)=>t==='cooldown'&&e.uid===2}});assert.deepEqual(scene(h),[]);
    h.entries[1].selective=true;h.entries[1].keysecondary=['铜铃'];
    await h.scan(query);assert.deepEqual(scene(h),[]);
    await h.scan(['我带着铜铃。',...query]);assert.deepEqual(scene(h),['白芷']);
    h.entries[1].content = '白芷是白鹿医馆的馆长。';
    await h.scan(['我带着铜铃。',...query]);assert.deepEqual(scene(h),[]);
    h.entries[1].content = '白芷经营翠竹医馆。';
    await h.scan(['我带着铜铃。',...query]);assert.deepEqual(scene(h),['白芷']);
    h.settings.smartWorldInfo.maxEntries=0;
    await h.scan(query);assert.deepEqual(selected(h),[]);
});

test('ACU text is never a scene source or personnel directory. Database activations keep their original identity', async () => {
    const h = await setup();
    const db=entry(8,'日记','翠竹医馆的馆长，负责门诊。',{key:['AM0001']});
    const other=entry(9,'总结条目2','翠竹医馆的馆长。',{key:['AM0002']});
    h.entries.push(db,other);
    const all=await h.scan(['我进入翠竹医馆。<recall>AM0001</recall>'],{native:[db]});
    assert.equal(all.get('book.8'),db);assert.ok(!all.has('book.9'));assert.deepEqual(scene(h),['白芷']);
    const control=await h.scan(['<match>AM0001</match><recall>深夜，我进入翠竹医馆。</recall>'],{native:[db]});
    assert.deepEqual([...control.keys()],['book.8']);assert.equal(h.requests,0);
});

test('bookshop counter, changed destination and closure are distinguished, including prose after the place', async () => {
    const h = await makeHost();
    h.entries = [entry(1,'白鹭书局','柜台旁放着宫灯。'),entry(2,'柳川','柳川负责经营白鹭书局。曾经学过木工。'),
        entry(3,'楚宁','白鹭书局的夜班管理员，在柜台值班。'),entry(4,'南巷','北门靠山。')];
    for(const [query,expected] of [
        ['我走进白鹭书局买书。',['柳川']],['我走进白鹭书局，在柜台问价格。',['柳川']],
        ['入夜，我走到了白鹭书局的柜台问价。',['楚宁']],['晚上，我在白鹭书局里翻书。',['楚宁']],
        ['我刚走进白鹭书局，才发现它早已停业。',[]], ['我走进了白鹭书局，接着走了出去。',[]],
        ['我走进白鹭书局，马上去了南巷。',[]], ['我走进白鹭书局，又从里面退出来。',[]],
        ['我走进白鹭书局旁边的小店。',[]], ['我在白鹭书局附近。',[]],
    ]) {
        await h.scan([query]);assert.deepEqual(scene(h),expected,query);
    }
});

test('verbatim responsibility outside a fixed service vocabulary can disambiguate, and never steals the final slot', async () => {
    const h = await makeHost();
    h.entries = [entry(1,'星象台','一座山上的白塔。'),entry(2,'凌夕','星象台的管理员，负责校准星盘。'),
        entry(3,'明镜','星象台的管理员，负责记录潮汐。'),entry(4,'雨燕','一种会飞的鸟。')];
    const q = ['我进入星象台，询问星盘的事。'];
    await h.scan(q); assert.deepEqual(scene(h),['凌夕']);
    await h.scan(['我进入星象台。']);assert.deepEqual(scene(h),[]);
    h.settings.smartWorldInfo.maxEntries=2;
    await h.scan(['雨燕归来。'+q[0]]); assert.deepEqual(selected(h).sort(),['星象台','雨燕'].sort());
});

test('a location clue can already identify a post, but the host still needs a name if the text omits it', async () => {
    const h = await makeHost();
    const entryOnly = entry(2,'闻风','塔林镇北门的守卫队长，负责核对通行凭证。');
    h.entries=[entry(1,'塔林镇','四周有护城河。'),entryOnly];
    const all = await h.scan(['我来到塔林镇北门，交出通行凭证。']);
    assert.equal(h.ui.lastScan.selected[1].hit.reason,'phrase');
    assert.equal(all.get('book.2').content,'【闻风】\n'+entryOnly.content);
    assert.deepEqual(scene(h),[]);
    entryOnly.key = ['门卫'];
    const noLabel = await h.scan(['我来到塔林镇北门，交出通行凭证。']);
    assert.equal(noLabel.get('book.2').content,entryOnly.content);
});

test('a standing assignment needs a matching task, and a previously cached search respects the live budget', async () => {
    const h = await makeHost();
    const db = entry(3,'航行日志','| 远航 |',{key:['AM0001']});
    h.entries=[entry(1,'北岸码头','旧栈桥。'),entry(2,'赵澜','赵澜常驻北岸码头，负责货物装卸。'),db];
    const query=['我到了北岸码头，去找装卸的人。'];
    await h.scan(['我到了北岸码头。']);assert.deepEqual(scene(h),[]);
    await h.scan(query);assert.deepEqual(scene(h),['赵澜']);
    const searches=h.searches;
    const all=await h.scan(query,{native:[db,h.entries[0]],budget:{current:10,overflowed:true}});
    assert.deepEqual(scene(h),[]);assert.equal(all.get('book.3'),db);
    assert.match(h.ui.lastScan.rows[1].reason,/预算/);
    await h.scan(query,{budget:{current:1600,overflowed:false}});
    assert.equal(h.searches,searches);assert.deepEqual(scene(h),['赵澜']);
});

test('a person with an unverified title cannot leak comments. Name labels are never inserted twice', async () => {
    const h = await setup();
    const query=['深夜，我来到翠竹医馆。'];
    const p = h.entries[2];
    const expanded = {...p,content:'宋宁，'+p.content};
    const all = await h.scan(query,{native:[expanded]});
    assert.equal(all.get('book.3').content,expanded.content);
    p.comment = '伏笔【不可透露】';
    const noName = await h.scan(query);
    assert.ok(![...noName.values()].some(r=>r.content.includes('伏笔')));
    p.comment='宋宁';
    await h.scan(query);assert.equal(h.ui.lastScan.selected[1].hit.label,'宋宁');
});

test('a job identified by a description alone still carries its name, without printing unrelated titles or identifying another subject', async () => {
    const h = await makeHost();
    const person = entry(1,'凌夕','星象台的管理员，负责观测蓝色流星。');
    const other = entry(2,'总档案','罗文是北码头的店主，负责运送绿松石。');
    const item = entry(3,'青玉','工坊里的青色宝石。');
    h.entries=[person,other,item];
    const result=await h.scan(['谁负责观测蓝色流星？']);
    assert.equal(result.get('book.1').content,'【凌夕】\n'+person.content);
    assert.equal((await h.scan(['负责运送绿松石'])).get('book.2').content,other.content);
    assert.equal((await h.scan(['工坊里的青色宝石'])).get('book.3').content,item.content);
    assert.equal((await h.scan(['我要找凌夕。'])).get('book.1'),person);
});

test('a short clock statement or indoor detail can qualify an arrival in the same message only', async () => {
    const h = await setup();
    for(const [text,want] of [
        ['天色已晚。我正站在翠竹医馆里。',['宋宁']],['夜色渐深。我在翠竹医馆前台等候。',['宋宁']],
        ['我抵达翠竹医馆，此时已是夜间。',['宋宁']],['我走进翠竹医馆。大厅里挤满了人。',['白芷']],
        ['我总算到了翠竹医馆。',['白芷']],['我推开翠竹医馆的门，跨了进去。',['白芷']],
        ['我推开翠竹医馆的门，朝里看了一眼。',[]],['我走进翠竹医馆。大厅里没人，我退了出去。',[]],
        ['我走进翠竹医馆。另一边，白鹿医馆灯火通明。',[]],['我走进翠竹医馆。镜头一转，已是午夜。',[]],
        ['我进入翠竹医馆，询问夜间的费用。',['白芷']],['白天，我走进翠竹医馆，打听昨晚的情况。',['白芷']],
    ]) {
        await h.scan([text]);assert.deepEqual(scene(h),want,text);
    }
    await h.scan(['昨晚我走进翠竹医馆。','大堂里很安静。']);assert.deepEqual(scene(h),[]);
});

test('single-subject fields support separate workplaces, roles, duties and shifts without merging profiles', async () => {
    const h = await makeHost();
    const person = entry(2, '左安', '职业：管理员\n工作地点：灰岩仓库\n职责：清点货物');
    h.entries = [entry(1, '灰岩仓库', '一座红砖建筑。'), person,
        entry(3, '言真', '【职位】灰岩仓库的夜班守卫\n【职责】巡逻')];
    const q = ['我走进灰岩仓库，想请人清点。'];
    const result = await h.scan(q);
    assert.equal(result.get('book.2').content, `【左安】\n${person.content}`);
    assert.deepEqual(scene(h), ['左安']);
    await h.scan(['凌晨，我来到灰岩仓库。']);
    assert.deepEqual(scene(h), ['言真']);
    await h.scan(['我抵达灰岩仓库。']);
    assert.deepEqual(scene(h), []);
    for (const extra of ['\n工作单位：另一座仓库', '\n姓名：丁一', '\n姓名：左安\n姓名：左安', '\n已调离']) {
        h.entries[1] = { ...person, content: person.content + extra };
        await h.scan(q);
        assert.deepEqual(scene(h), [], extra);
    }
});

test('a current service request must match an actual duty immediately after a visit, even with one free slot', async () => {
    const h = await makeHost({ maxEntries: 1 });
    const first = '*我刚走进海星剧院。*';
    const request = '“请问可以买票吗？”';
    h.entries = [entry(1, '海星剧院', '大厅里立着雕塑。'), entry(2, '丁遥', '- 职务：海星剧院的售票员\n- 职责：协助买票'),
        entry(3, '陆航', '海星剧院的经理。'), entry(4, '叶芯', '海星剧院的管理员，负责灯光。')];
    const all = await h.scan([first, request]);
    assert.deepEqual([...all.keys()], ['book.2']);
    assert.equal(h.ui.lastScan.selected[0].hit.depth, 1);
    assert.ok(all.get('book.2').content.includes('丁遥'));
    h.settings.smartWorldInfo.maxEntries = 6;
    await h.scan([first, request]);
    assert.deepEqual(selected(h), ['丁遥', '海星剧院']);
    await h.scan(['我走进海星剧院。请帮我买票。']);
    assert.deepEqual(scene(h), ['丁遥']);
    for (const pair of [[first, '嗯，继续。'], [first, '我想问点事。'], [first, '我要去北站买票。'],
        [first, '今天不想买票。'], [first, '我要买票，也想问问灯光。'], [first, '听说可以买票。'],
        [first, '<match>我要买票。</match>'], [first, '轻轻关上门。', request], ['我走出海星剧院。', request],
        ['明年，我走进海星剧院。', request], ['我走进海星剧院，又走回了车上。'], ['我抵达海星剧院，里面空无一人。']]) {
        await h.scan(pair);
        assert.deepEqual(scene(h), [], pair.join(' / '));
    }
    h.settings.smartWorldInfo.contextDepth = 1;
    await h.scan([first, request]);
    assert.deepEqual(selected(h), []);
});

test('a named profile can supply an activity only with an arrival and a matching local action', async () => {
    const h = await makeHost();
    h.entries = [entry(1, '平沙码头', '北面有座栈桥。'), entry(2, '江朔', '姓名：江朔\n日常：常在平沙码头编织渔网。')];
    const q = ['我来到平沙码头。', '我想请人编织。'];
    const first = await h.scan(q);
    assert.equal(first.get('book.2'), h.entries[1]);
    assert.equal(h.ui.lastScan.selected[0].hit.reason, 'activity');
    for (const lines of [['我来到平沙码头。'], ['我站在平沙码头外。', q[1]], [q[0], '这里能修船吗？']]) {
        await h.scan(lines);
        assert.ok(!selected(h).includes('江朔'));
    }
    for (const text of ['父亲在平沙码头编织渔网。', '曾在平沙码头编织渔网。', '在平沙码头外编织渔网。',
        '在平沙码头编织渔网。\n姓名：柳河', '在平沙码头编织渔网。后来离开了。']) {
        h.entries[1].content = '姓名：江朔\n简介：' + text;
        await h.scan(q);
        assert.ok(!selected(h).includes('江朔'), text);
    }
});

async function directoryHost() {
    const h = await makeHost();
    h.entries = [entry(1, '鸣砂营地', '南边有一眼泉。'), entry(2, '林朔', '姓名：林朔\n概况：鸣砂营地驯鹰师。'),
        entry(3, '何淮', '姓名：何淮\n概况：星月集市修伞匠。'),
        entry(4, '人物索引', '# 南部\n- 林朔：鸣砂营地驯鹰师，擅长吹笛。\n- 何淮：星月集市修伞匠。', { key: [] })];
    return h;
}

test('an existing directory can confirm a profile without the venue listing the name or injecting the directory', async () => {
    const h = await directoryHost();
    const q = ['我步入鸣砂营地。'];
    const result = await h.scan(q);
    assert.deepEqual([...result.keys()], ['book.1', 'book.2']);
    assert.equal(result.get('book.2'), h.entries[1]);
    assert.equal(h.ui.lastScan.selected[1].hit.reason, 'roster');
    const output = {};
    h.ui.renderRows(output, h.ui.lastScan.selected);
    assert.match(output.innerHTML, /名录与人物原文一致/);
    assert.match(output.innerHTML, /鸣砂营地驯鹰师/);
    assert.match(output.innerHTML, /book\.4/);
    await h.scan(['听说鸣砂营地有座塔。']);
    assert.deepEqual(selected(h), ['鸣砂营地']);
    await h.scan(q, { budget: { overflowed: true } });
    assert.deepEqual(selected(h), ['鸣砂营地']);
    await h.scan(q, { timedEffects: { isEffectActive: (type, e) => type === 'delay' && e.uid === 4 } });
    assert.deepEqual(selected(h), ['鸣砂营地']);
    h.entries[3].key = ['AM0001'];
    const db = await h.scan(q, { native: [h.entries[3]] });
    assert.deepEqual(selected(h), ['鸣砂营地']);
    assert.equal(db.get('book.4'), h.entries[3]);
});

test('a directory never connects names across books, former roles, a single stray bullet, or an ambiguous list', async () => {
    const h = await directoryHost();
    const q = ['我进入鸣砂营地。'];
    const [place, person, other, roster] = h.entries;
    for (const changed of [
        { ...person, world: 'elsewhere' }, { ...person, content: '姓名：林朔\n概况：曾任鸣砂营地驯鹰师。' },
        { ...person, content: '姓名：林朔\n概况：鸣砂营地饲养员。' },
        { ...person, content: '姓名：林朔\n概况：父亲是鸣砂营地驯鹰师。' },
        { ...person, content: '姓名：林朔\n概况：鸣砂营地驯鹰师。\n姓名：杨君' },
    ]) {
        h.entries = [place, changed, other, roster];
        await h.scan(q);
        assert.deepEqual(selected(h), ['鸣砂营地']);
    }
    h.entries = [place, person, other, { ...roster, content: '- 林朔：鸣砂营地驯鹰师。' }];
    await h.scan(q);
    assert.deepEqual(selected(h), ['鸣砂营地']);
    h.entries = [place, person, { ...other, content: '姓名：何淮\n概况：鸣砂营地修伞匠。' },
        { ...roster, content: roster.content.replace('星月集市', '鸣砂营地') }];
    for (const order of [h.entries, [...h.entries].reverse()]) {
        h.entries = order;
        await h.scan(q);
        assert.deepEqual(selected(h), ['鸣砂营地']);
        await h.scan([...q, '我想请人修伞。']);
        assert.equal(selected(h)[0], '何淮');
    }
});

test('a shift in a separate job field belongs to the explicit workplace, including a follow-up request', async () => {
    const h = await makeHost();
    const night = '深夜，我走进银帆展厅。';
    const request = '想找人巡逻。';
    const person = entry(2, '白帆', '职业：夜班管理员\n工作地点：银帆展厅\n职责：夜间巡逻。');
    h.entries = [entry(1, '银帆展厅', '常举办画展。'), person];
    for (const lines of [[night], [night, request], [night, '我现在想找人巡逻。']]) {
        const all = await h.scan(lines);
        assert.deepEqual(scene(h), ['白帆'], lines.join(' / '));
        assert.equal(all.get('book.2').content, `【白帆】\n${person.content}`);
    }
    await h.scan(['白天，我走进银帆展厅。']);
    assert.deepEqual(scene(h), []);
    for (const extra of ['\n班次：白班', '\n工作地点：别处', '\n状态：休假']) {
        h.entries[1] = { ...person, content: person.content + extra };
        await h.scan([night, request]);
        assert.deepEqual(scene(h), [], extra);
    }
    h.entries[1] = { ...person, content: person.content.replace('夜班管理员', '别处的夜班管理员') };
    await h.scan([night]);
    assert.deepEqual(scene(h), []);
});

test('the entire action after a venue counts, with or without a comma, including on the preceding turn', async () => {
    const h = await makeHost();
    h.entries = [entry(1, '天光画室', '窗外有老树。'), entry(2, '林雾', '天光画室的负责人，负责装裱。')];
    for (const end of ['，转身就回家了。', '，从后门出去了。', '内又走了出来。', '里转身离去。', '，发现一个人也没有。', '，里面没人。']) {
        const q = '我走进天光画室' + end;
        for (const lines of [[q], [q, '想找人装裱。']]) {
            await h.scan(lines);
            assert.deepEqual(scene(h), [], lines.join(' / '));
        }
    }
    await h.scan(['我走进天光画室里，想问问回家的路。']);
    assert.deepEqual(scene(h), ['林雾']);
});

test('a directory needs a place and a current role for arrival alone. A place alias can establish the venue', async () => {
    const h = await directoryHost();
    const [place, person, other, roster] = h.entries;
    async function visit(site, role, lines = [`我走进${site.comment}。`]) {
        const head = site.comment + role;
        h.entries = [site, { ...person, content: `姓名：林朔\n概况：${head}。` }, other,
            { ...roster, content: roster.content.replace('鸣砂营地驯鹰师', head) }];
        await h.scan(lines);
        return selected(h).includes('林朔');
    }
    for (const role of ['旅客', '临时来宾', '参观者', '驯鹰师的女儿', '前驯鹰师', '常见面孔']) {
        assert.equal(await visit(place, role), false, role);
    }
    assert.equal(await visit(entry(1, '星光剑', '一件古物。'), '锻造师'), false);
    const alias = entry(1, '鸣砂', '远处有山。', { key: ['鸣砂', '北方营地'] });
    assert.equal(await visit(alias, '驯鹰师'), true);
    assert.equal(await visit(alias, '驯鹰师', ['我走进北方营地。']), true);
    assert.equal(await visit(place, '驯鹰师的女儿', ['我走进鸣砂营地。', '我想请人驯鹰。']), false);
});

test('an unrelated former workplace in a marked history field does not make a current post inactive', async () => {
    const h = await makeHost();
    const body = '职务：青松书店的店主\n过往经历：两年前离开了旧城。';
    h.entries = [entry(1, '青松书店', '有一座钟。'), entry(2, '方蓝', body)];
    await h.scan(['我走进青松书店。']);
    assert.deepEqual(scene(h), ['方蓝']);
    h.entries[1].content = body + '\n近况：已经离职。';
    await h.scan(['我走进青松书店。']);
    assert.deepEqual(scene(h), []);
});

test('a hidden editor label cannot become an injected name even when a bare keyword matches it', async () => {
    const h = await makeHost();
    const secret = entry(2, '【保密】真名', '碧海客栈的掌柜。', { key: ['真名'] });
    h.entries = [entry(1, '碧海客栈', '房门朝南。'), secret];
    const result = await h.scan(['我走进碧海客栈。']);
    assert.ok(![...result.values()].some(e => e.content.includes('真名')));
});

test('directory confirmation checks who holds the post, without rejecting family in the next clause', async () => {
    const h = await directoryHost();
    const person = h.entries[1];
    for (const [clause, valid] of [
        ['鸣砂营地驯鹰师，女儿在城里读书。', true],
        ['父亲是鸣砂营地驯鹰师，自己在城里读书。', false],
        ['鸣砂营地驯鹰师的女儿，喜欢吹笛。', false],
        ['过往经历：鸣砂营地驯鹰师。', false],
    ]) {
        person.content = `姓名：林朔\n${clause}`;
        await h.scan(['我进入鸣砂营地。']);
        assert.equal(selected(h).includes('林朔'), valid, clause);
    }
});

test('the inspector separates arrival, current request and source text and escapes each one', async () => {
    const h = await makeHost();
    h.entries = [entry(1, '北风码头', '一座石桥。'),
        entry(2, '方蓝', '职业：管理员\n工作地点：北风码头\n职责：清点货物 & 箱数\n班次：夜班')];
    await h.scan(['深夜，我来到北风码头。', '请帮我清点。']);
    const list = {};
    h.ui.renderRows(list, h.ui.lastScan.selected);
    assert.match(list.innerHTML, /上条.*深夜.*来到北风码头/);
    assert.match(list.innerHTML, /本轮.*清点/);
    assert.match(list.innerHTML, /设定.*管理员.*夜班.*清点货物 &amp; 箱数/);
    assert.doesNotMatch(list.innerHTML, /<pre|data-review/);
});

test('explicit profiles can identify an unfamiliar trade by an exact task. Ties explain why nobody was selected', async () => {
    const h = await makeHost();
    const q = ['我走进安沙集市。', '我想请人修理。'];
    const profile = (name, trade, task) => `姓名：${name}\n职业：${trade}\n工作地点：安沙集市\n职责：${task}`;
    const known = entry(2, '童清', profile('童清', '修伞匠', '修理旧伞'));
    h.entries = [entry(1, '安沙集市', '潮声很近。'), known];
    await h.scan([q[0]]);
    assert.deepEqual(selected(h), ['安沙集市']);
    const all = await h.scan(q);
    assert.equal(all.get('book.2'), known);
    assert.deepEqual(scene(h), ['童清']);
    for (const role of ['前修伞匠', '修伞匠的女儿', '游客', '另一处的修伞匠']) {
        h.entries[1] = { ...known, content: profile('童清', role, '修理旧伞') };
        await h.scan(q);
        assert.deepEqual(scene(h), [], role);
    }
    h.entries[1] = known;
    h.entries.push(entry(3, '桑羽', profile('桑羽', '织网匠', '修理渔网')));
    await h.scan(q);
    assert.deepEqual(selected(h), []);
    for (const row of h.ui.lastScan.rows.slice(1)) assert.match(row.reason, /多人符合/);
    await h.scan([q[0], '我想请人修理渔网。']);
    assert.equal(selected(h)[0], '桑羽');
});
