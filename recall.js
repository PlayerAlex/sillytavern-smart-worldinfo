// One in-memory search index per set of world books. No conversation or model state.
const STOP = new Set(('这个 那个 这些 那些 他们 她们 我们 你们 这里 那里 这样 那样 知道 看到 看着 ' +
    '什么 怎么 为什么 然后 还是 已经 现在 自己 一个 一下 一些 只是 没有 就是 如果 可以 时候 因为 ' +
    '所以 但是 还有 说着 说道 开始 继续 起来 过来 出去 进行 需要 可能 一直 非常 对方 角色 人物 介绍 ' +
    'the and are you she that this for with her his from was have').split(' '));
const DISCOURSE = /为什么|怎么(?:样)?|什么(?:时候)?|有没有|会不会|好不好|能不能|是不是|没有|已经|刚才|现在|今天|昨天|明天|这次|然后|于是|好像|似乎|([看想问说听试等瞧走笑])\1|[吗呢吧啊呀哦嗯嘛啦]/g;
const PARTICLE = /[的了着]/;
// Conversational wording may support an independent clue, but cannot anchor one.
const CASUAL = /到底|有些|还没|(?:[我你他她它]也?不)?知道|觉得|不好意思/g;
const SENTENCE_END = /[。！？!?\r\n；;.]/;
const NEAR = 64;
const MAX_PHRASE = 18;
const FOLLOW_UP = /那件|那位|那些|这件|这位|[他她它](?:们)?(?:呢|的|还|现在|怎么|到底|在|说|有|是|会|去|要|能|想|[？?])|^(?:[他她它]|那人|此人)|\b(?:he|she|they|that one)\b/i;
const TOPIC_CHANGE = /换(?:个|一个)?话题|另一个问题|镜头(?:一)?转|切换场景|场景切换|转场到|说点别的/;
const FILLER = /^(?:嗯|好[的吧啊]?|哦|是[啊的]?|行|知道了|继续|笑了笑|ok(?:ay)?|yes|no|[\s\p{P}\p{S}])+$/iu;

// Strip hidden material before all lookups, including regexes and secondary keys.
// Keep the original punctuation for user-defined regular expressions.
function stripHidden(text) {
    return String(text ?? '')
        .replace(/<!--[\s\S]*?(?:-->|$)|<(think|thinking|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ');
}

export function visibleText(text) {
    return stripHidden(text).replace(/<[^<>\n]{1,100}>|\{\{[^{}\n]+\}\}/g, ' ').replace(/^@@[^\n]*/gm, ' ').trim();
}

// Only clean lookup copies. Native activation still sees the original codes.
function withoutControls(text) {
    return String(text ?? '').replace(/<(recall|match|记忆回溯|已发生的事件概览)(?=[\s>])[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ');
}

export function settingText(text) {
    return visibleText(withoutControls(text).replace(/(?<![\p{L}\p{N}_])AM\d{4,}(?![\p{L}\p{N}_])/giu, ' '));
}

// Keep the same evidence boundary for local relations and optional extraction.
// Suppress entire nested blocks before splitting sentences. Leave identity
// placeholders intact so local evidence can still quote the original wording.
export function profileText(source) {
    const text = source.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ');
    const controls = /\{\{\s*(?:user|char)\s*\}\}|\{\{|\}\}|<(\/?)(think|thinking|reasoning|hidden|private|script|recall|match|记忆回溯|已发生的事件概览)(?=[\s>])[^>]*>/gi;
    const stack = [];
    let visible = '', start = 0;
    for (const match of text.matchAll(controls)) {
        const token = match[0];
        if (token.startsWith('{{') && token.length > 2) continue;
        const kind = match[2]?.toLowerCase() || 'macro';
        if (token === '}}' || match[1]) {
            if (stack.at(-1) === kind) {
                stack.pop();
                if (!stack.length) start = match.index + token.length;
            }
        } else {
            if (!stack.length) visible += text.slice(start, match.index) + ' ';
            stack.push(kind);
        }
    }
    if (!stack.length) visible += text.slice(start);
    return visible.replace(/^[ \t>*#•-]*(?:@@|\/\/|(?:备注|编者注|编辑备注|作者注|注释|notes?|comment)\s*[:：])[^\n]*/gim, ' ')
        .replace(/[“「『"][^”」』"]*(?:[”」』"]|$)/g, ' ');
}

const RUNS = /[\u3400-\u9fff]{2,}|[a-z0-9][a-z0-9_-]+/gi;
const maskDiscourse = text => text.replace(DISCOURSE, word => ' '.repeat(word.length));

function* terms(text) {
    for (const match of maskDiscourse(text).matchAll(RUNS)) {
        const word = match[0];
        if (word.charCodeAt(0) < 0x3400) {
            if (!STOP.has(word.toLowerCase()) && !/^\d+$/.test(word)) yield [word, match.index];
            continue;
        }
        for (let i = 0; i < word.length - 1; i++) {
            for (let size = 2; size <= 3 && i + size <= word.length; size++) {
                const token = word.slice(i, i + size);
                // An exact trigram with one particle can corroborate another clue.
                // Do not count a particle as a word or an independent anchor.
                const support = PARTICLE.test(token);
                if (support && (size < 3 || PARTICLE.test(token.replace(PARTICLE, '')))) continue;
                if (!STOP.has(token)) yield [token, match.index + i, support];
            }
        }
    }
}

// Index Han positions once. Materialize BM25F weights only for n-grams used
// by a query, instead of allocating two tokens and posting lists per character.
function buildPostings(rows) {
    const postings = new Map();
    // Link positions in field order, reserving 0 for the end of a chain.
    const size = rows.reduce((n, r) => n + r.names.length + r.description.length + r.body.length, 1);
    const first = new Uint32Array(16384), last = new Uint32Array(16384);
    const next = new Uint32Array(size), owner = new Uint32Array(size);
    const sources = [];
    let offset = 1;
    const slot = (text, at) => (text.charCodeAt(at) * 31 + text.charCodeAt(at + 1)) & 16383;
    function add(list, i, norm) {
        if (list[list.length - 2] === i) list[list.length - 1] += norm;
        else list.push(i, norm);
    }
    const fields = [['names', 2.8, .35], ['description', 1.8, .5], ['body', 1, .65]].map(([key, weight, b]) => {
        const lengths = rows.map(row => row[key].length).filter(Boolean);
        const average = lengths.reduce((a, n) => a + n, 0) / (lengths.length || 1);
        return { key, weight, b, average };
    });
    for (const [i, row] of rows.entries()) {
        for (const { key, weight, b, average } of fields) {
            if (!row[key]) continue;
            const norm = weight / (1 - b + b * row[key].length / average);
            const text = maskDiscourse(row[key]);
            const source = sources.push({ text, i, norm, offset }) - 1;
            RUNS.lastIndex = 0;
            let match;
            while ((match = RUNS.exec(text))) {
                if (text.charCodeAt(match.index) >= 0x3400) {
                    for (let at = match.index; at + 1 < RUNS.lastIndex; at++) {
                        const bucket = slot(text, at), pos = offset + at;
                        owner[pos] = source;
                        if (last[bucket]) next[last[bucket]] = pos;
                        else first[bucket] = pos;
                        last[bucket] = pos;
                    }
                } else {
                    const word = match[0];
                    if (STOP.has(word.toLowerCase()) || /^\d+$/.test(word)) continue;
                    const term = row.sensitive && /[a-z]/i.test(word) ? `=${word}` : word.toLowerCase();
                    if (!postings.has(term)) postings.set(term, []);
                    add(postings.get(term), i, norm);
                }
            }
            offset += text.length;
        }
    }
    const maxIdf = Math.log((rows.length + 1) / 1.5);
    function weight(list) {
        const df = list.length / 2;
        if (rows.length >= 6 && df > rows.length * .45) return undefined;
        const idf = Math.log((rows.length + 1) / (df + .5)) / maxIdf;
        for (let j = 1; j < list.length; j += 2) list[j] = idf * (2.2 * list[j]) / (1.2 + list[j]);
        return list;
    }
    for (const [term, list] of postings) postings.set(term, weight(list));
    function get(term) {
        if (term.charCodeAt(0) < 0x3400 || postings.has(term)) return postings.get(term);
        const start = first[slot(term, 0)];
        if (!start) return;
        const list = [];
        for (let pos = start; pos; pos = next[pos]) {
            const field = sources[owner[pos]];
            // Verify every character, including the third one and bucket collisions.
            if (field.text.startsWith(term, pos - field.offset)) add(list, field.i, field.norm);
        }
        if (!list.length) return; // Do not retain words absent from the book.
        const result = weight(list);
        postings.set(term, result);
        return result;
    }
    return { get };
}

function wholeAt(text, start, length) {
    return !/\w/.test(text[start - 1] || '') && !/\w/.test(text[start + length] || '');
}

export function matchesLiteral(text, key, sensitive, whole) {
    const haystack = text.normalize('NFKC');
    const needle = key.normalize('NFKC');
    const source = sensitive ? haystack : haystack.toLowerCase();
    const target = sensitive ? needle : needle.toLowerCase();
    if (!target) return false;
    for (let at = source.indexOf(target); at !== -1; at = source.indexOf(target, at + 1)) {
        if (!whole || /\s/.test(target) || wholeAt(source, at, target.length)) return true;
    }
    return false;
}

export function buildRecallIndex(documents, parseRegex = () => null) {
    const buckets = new Map();
    const patterns = [];
    const rows = documents.map((doc, i) => {
        const names = new Map();
        function addName(raw, title) {
            const name = raw.normalize('NFKC').trim();
            if (!name) return;
            const folded = name.toLowerCase();
            const id = doc.sensitive ? name : folded;
            if (names.has(id)) return;
            names.set(id, name);
            const first = folded[0];
            if (!buckets.has(first)) buckets.set(first, []);
            const whole = (doc.whole ?? /^[a-z0-9_]+$/i.test(name)) && !/\s/.test(name);
            buckets.get(first).push({ name, folded, whole, title, i });
        }
        if (doc.title && !parseRegex(doc.title)) addName(doc.title, true);
        for (const key of doc.keys) {
            const regex = parseRegex(key);
            if (regex) patterns.push({ i, regex });
            else addName(key, false);
        }
        const title = doc.title?.normalize('NFKC').trim() || '';
        return { key: doc.key, world: doc.world, sensitive: doc.sensitive, names: [...names.values()].join(' '), title,
            source: doc.content, suggestions: doc.suggestions, plainTitle: (doc.comment ?? title).trim() === title, literalTitle: doc.keys.includes(title),
            // Stripping a category or a private note is useful for search,
            // but must never turn that comment into a name in the prompt.
            label: /^[\u3400-\u9fff]{2,5}$/.test(title) && doc.keys.includes(title)
                && (doc.comment ?? title).trim() === title ? title : '',
            description: visibleText(doc.description).normalize('NFKC'), body: visibleText(doc.content).normalize('NFKC') };
    });
    for (const bucket of buckets.values()) bucket.sort((a, b) => b.name.length - a.name.length);
    const suggestedRoles = new Set();
    for (const row of rows) for (const hint of row.suggestions || []) suggestedRoles.add(hint.role);
    return { rows, buckets, patterns, suggestedRoles: [...suggestedRoles], postings: null };
}

// Preserve offsets. A name alone cannot serve as body evidence, but it may
// qualify an independent property in the same setting, e.g. 雪港的宵禁.
function scanNames(index, text, eligible, record) {
    const lower = text.toLowerCase();
    const rest = [], names = [];
    let last = 0;
    for (let start = 0; start < lower.length; start++) {
        const bucket = index.buckets.get(lower[start]);
        if (!bucket) continue;
        const owners = [];
        let length = 0;
        for (const alias of bucket) {
            if (alias.name.length < length) break;
            if (!lower.startsWith(alias.folded, start)) continue;
            const row = index.rows[alias.i];
            if (eligible && !eligible.has(row.key)) continue;
            if (row.sensitive && !text.startsWith(alias.name, start)) continue;
            if (alias.whole && !wholeAt(text, start, alias.name.length)) continue;
            length = alias.name.length;
            owners.push(alias);
        }
        if (!length) continue;
        const titles = owners.filter(x => x.title);
        for (const { i, name, title, folded } of owners) {
            const shared = owners.length > 1 && !(title && titles.length === 1);
            const weak = (name.length === 1 && text !== name) || STOP.has(folded);
            record(i, weak ? 'weak' : shared ? 'shared' : title ? 'title' : 'keyword', [name]);
        }
        rest.push(text.slice(last, start), ' '.repeat(length));
        if (length >= 2 && !STOP.has(owners[0].folded)) names.push({ at: start, word: text.slice(start, start + length) });
        last = start + length;
        start = last - 1;
    }
    rest.push(text.slice(last));
    return { rest: rest.join(''), names };
}

// A property can be shared by several entries. Check the full evidence
// against the posting list of that property, not every entry in the book.
function uniqueTo(index, i, hit, matches) {
    if (hit.unique) return true;
    const list = index.postings.get(hit.word);
    for (let j = 0; j < list.length; j += 2) {
        if (list[j] !== i && matches(index.rows[list[j]])) return false;
    }
    return true;
}

function informativePhrase(phrase, text, end) {
    // A question can share the first character of its predicate with the source.
    // Do not let that character complete a short quote unless the rest also matches.
    if (phrase.endsWith('有') && text.startsWith('什么', end)) phrase = phrase.slice(0, -1);
    const core = phrase.replace(DISCOURSE, ' ').replace(/[的了着]/g, ' ');
    if (core.replaceAll(' ', '').length < 4) return false;
    const specific = core.replace(CASUAL, ' ');
    return specific === core || /[\u3400-\u9fff]{3}/.test(specific) || specific.replaceAll(' ', '').length >= 5;
}

// A repeated seed has the same possible quotes up to the next punctuation.
// Do this once for the query, before fanning out to the posting list.
function newPhraseContext(text, at, word, seen, min) {
    const end = at + word.length;
    const left = text.slice(Math.max(0, at - MAX_PHRASE), at).match(/[\u3400-\u9fff]*$/)[0];
    const right = text.slice(end, end + MAX_PHRASE).match(/^[\u3400-\u9fff]*/)[0];
    const length = left.length + word.length + right.length;
    if (length < min) return 0;
    const key = left + '\0' + word + '\0' + right;
    if (seen.has(key)) return 0;
    seen.add(key);
    return Math.min(length, MAX_PHRASE);
}

// Extend a real index hit in both directions in one field. The original text
// keeps particles and names intact. Neither a name nor a particle is a seed.
function findPhrase(index, i, hits, text) {
    const row = index.rows[i];
    let best = '';
    for (const hit of hits) {
        if (hit.maxPhrase <= best.length) continue;
        const { at, word } = hit;
        for (const field of [row.description, row.body, row.names]) {
            for (let pos = field.indexOf(word); pos !== -1; pos = field.indexOf(word, pos + 1)) {
                let a = at, b = at + word.length;
                while (b - a < MAX_PHRASE && a > 0 && text[a - 1] === field[pos + a - at - 1] && /[\u3400-\u9fff]/.test(text[a - 1])) a--;
                while (b - a < MAX_PHRASE && b < text.length && text[b] === field[pos + b - at] && /[\u3400-\u9fff]/.test(text[b])) b++;
                if (b - a <= best.length || b - a < (hit.unique ? 4 : 5)) continue;
                const phrase = text.slice(a, b);
                if (!informativePhrase(phrase, text, b)) continue;
                if (!uniqueTo(index, i, hit, r => r.body.includes(phrase) || r.description.includes(phrase) || r.names.includes(phrase))) continue;
                best = phrase;
                if (best.length === MAX_PHRASE || best.length === text.length) return best;
            }
        }
    }
    return best;
}

// Token ends are nondecreasing (2/3 Han characters or one whole Latin word).
// Weighted interval scheduling prevents overlapping n-grams from voting twice.
function independentScore(hits) {
    const best = [0];
    for (const hit of hits) {
        let n = best.length - 1;
        while (n && hits[n - 1].at + hits[n - 1].word.length > hit.at) n--;
        best.push(Math.max(best.at(-1), best[n] + hit.weight));
    }
    return best.at(-1);
}

function nearInEntry(row, a, b, sameClause) {
    const fold = !row.sensitive && /[a-z]/i.test(a + b);
    const left = fold ? a.toLowerCase() : a;
    const right = fold ? b.toLowerCase() : b;
    if (left === right) return false;
    for (const field of [row.description, row.body, row.names]) {
        const source = fold ? field.toLowerCase() : field;
        let i = source.indexOf(left), j = source.indexOf(right);
        while (i >= 0 && j >= 0) {
            if (Math.abs(i - j) <= NEAR && (i + left.length <= j || j + right.length <= i)) {
                const between = source.slice(Math.min(i, j), Math.max(i, j));
                if (!SENTENCE_END.test(between) && !(sameClause && /[,，]/.test(between))) return true;
            }
            if (i < j) i = source.indexOf(left, i + 1);
            else j = source.indexOf(right, j + 1);
        }
    }
    return false;
}

// Both lists are in query order. Recheck the local context at every occurrence,
// but search the source only once per distinct word pair.
function findPair(index, i, anchors, hits, text, byName = false) {
    const rejected = new Map();
    let first = 0, best, weight = 0;
    for (let k = 0; k < anchors.length; k++) {
        const anchor = anchors[k];
        if (byName ? !/^[\u3400-\u9fff]+$/.test(anchor.word) : anchor.weight <= weight) continue;
        const left = Math.max(anchor.at - NEAR, byName && k ? anchors[k - 1].at + anchors[k - 1].word.length : 0);
        const right = Math.min(anchor.at + NEAR, byName && anchors[k + 1] ? anchors[k + 1].at - 1 : text.length);
        while (first < hits.length && hits[first].at < left) first++;
        if (!rejected.has(anchor.word)) rejected.set(anchor.word, new Set());
        const misses = rejected.get(anchor.word);
        for (let j = first; j < hits.length && hits[j].at <= right; j++) {
            const hit = hits[j];
            if (misses.has(hit.word) || anchor.word.includes(hit.word) || hit.word.includes(anchor.word)) continue;
            const a = anchor.at < hit.at ? anchor : hit, b = a === anchor ? hit : anchor;
            if (a.at + a.word.length > b.at) continue;
            const between = text.slice(a.at + a.word.length, b.at);
            if (SENTENCE_END.test(between) || TOPIC_CHANGE.test(between)) continue;
            if (byName) {
                if (hit.support || hit.word.charCodeAt(0) < 0x3400 || /[,，](?!\s*[和与跟及或])/.test(between)) continue;
                if (hit.word.length === 2 && (!hit.unique || (between && !/[的在有是于和与跟]/.test(between)))) continue;
            } else if (!anchor.unique && (hit.word.length < 3 || anchor.word.charCodeAt(0) < 0x3400)) {
                continue;
            }
            const matches = row => nearInEntry(row, anchor.word, hit.word, byName && hit.word.length === 2);
            if (!matches(index.rows[i]) || !uniqueTo(index, i, byName ? hit : anchor, matches)) {
                misses.add(hit.word);
                continue;
            }
            best = [anchor.word, hit.word];
            if (byName) return best;
            weight = anchor.weight;
            break;
        }
    }
    return best;
}

function lexicalHits(index, text, { rest, names }, eligible) {
    // The question prefix in “银月环有什么用” is not evidence for “银月环有暗槽”.
    rest = rest.replace(/有(?=什么)/g, ' ');
    const anchorText = text.replace(CASUAL, word => ' '.repeat(word.length));
    const candidates = new Map();
    const seen = new Set(), contexts = new Set();
    for (const [word, at, support] of terms(rest)) {
        index.postings ??= buildPostings(index.rows);
        const lookups = /[a-z]/i.test(word) ? [word.toLowerCase(), `=${word}`] : [word];
        for (const term of lookups) {
            const list = index.postings.get(term);
            if (!list) continue;
            const repeated = seen.has(term);
            seen.add(term);
            const maxPhrase = !support && word.charCodeAt(0) >= 0x3400
                ? newPhraseContext(text, at, word, contexts, list.length === 2 ? 4 : 5) : 0;
            for (let j = 0; j < list.length; j += 2) {
                const i = list[j];
                if (eligible && !eligible.has(index.rows[i].key)) continue;
                if (!candidates.has(i)) candidates.set(i, []);
                candidates.get(i).push({ word, at, repeated, support, maxPhrase, unique: list.length === 2,
                    weight: list[j + 1] * (word.length >= 3 ? 1.45 : 1) });
            }
        }
    }
    const result = new Map();
    for (const [i, hits] of candidates) {
        const phrase = findPhrase(index, i, hits, text);
        // Keep every occurrence for proximity, but score each term only once.
        const score = independentScore(hits.filter(x => !x.repeated && !x.support));
        if (phrase) {
            result.set(i, { reason: 'phrase', words: [phrase], score });
            continue;
        }
        // Require a distinctive combination in both texts.
        // A single rare word may resolve a shared name, but cannot trigger alone.
        const anchors = hits.filter(x => !x.support && x.word.length >= 3 && anchorText.startsWith(x.word, x.at));
        const pair = findPair(index, i, anchors, hits, text) ?? findPair(index, i, names, hits, text, true);
        if (pair) result.set(i, { reason: 'clues', words: pair, score });
        else {
            const strongest = anchors.reduce((a, b) => b.unique && (!a || b.weight > a.weight) ? b : a, null);
            if (strongest) result.set(i, { reason: 'partial', words: [strongest.word], score });
        }
    }
    return result;
}

// Priority is used for ordering, never presented as a probability. A weak hit
// cannot enter the result just because there are still free slots.
const PRIORITY = { title: 7, regex: 6, keyword: 5, resolved: 4, phrase: 3, clues: 2, follow: 1, shared: 0, ambiguous: 0, partial: 0, weak: 0 };

function matchMessage(index, visible, eligible, cues = []) {
    const text = visible.normalize('NFKC');
    const hits = new Map();
    const record = (i, reason, words, score = 0) => {
        const prev = hits.get(i);
        // A possessive is not an independent keyword or quote. Reject just
        // this piece of evidence so a second, specific match can still win.
        const independent = reason === 'phrase' && cues.some(c => c.owner && words[0] === `${c.owner}的${c.word}`
            && !index.relations.byOwner.get(c.owner)?.has(c.role) && startsNamedPassage(index.rows[i].body, words[0]));
        // Even a wholly unfamiliar role may appear in an inverse assertion.
        // The speaker asking for "my X" cannot be identified by a different
        // speaker's "my X is ..." merely because those words are unique.
        const inversePhrase = reason === 'phrase' && /^我?的[\u3400-\u9fff]{2,12}$/.test(words[0])
            && new RegExp(`(?:我的${words[0].replace(/^我?的/, '')}(?:就是|是|:)|是我(?:唯一)?${words[0].replace(/^我/, '')})`).test(index.rows[i].body);
        const possessive = cues.length && (roleOnly(reason === 'regex' ? words[1] : words[0], cues)
            || (['phrase', 'clues', 'resolved'].includes(reason) && cues.some(c => words.every(w => c.quote.includes(w.replace(/是$/, ''))))));
        if (inversePhrase || (!independent && possessive)) {
            if (!prev) hits.set(i, { reason: 'otherFamily', words, score: 0, priority: 0, depth: 0 });
            return;
        }
        if (!prev || PRIORITY[reason] > prev.priority || (reason === 'shared' && prev.reason === 'weak')) {
            hits.set(i, { reason, words, score, priority: PRIORITY[reason], depth: 0 });
        }
    };
    if (!text) return hits;
    const query = scanNames(index, text, eligible, record);
    for (const { i, regex } of index.patterns) {
        if (eligible && !eligible.has(index.rows[i].key)) continue;
        regex.lastIndex = 0;
        const match = regex.exec(visible);
        if (match) record(i, 'regex', [regex.toString(), match[0].slice(0, 48)].filter(Boolean));
    }
    if (FILLER.test(text)) return hits;
    // An isolated “我的妈妈呢？” has no independent body clue. Title,
    // keyword and regex checks still run, but the postings can stay lazy.
    if (cues.length === 1 && cues[0].owner && /^[我你]/.test(cues[0].quote)
        && text.startsWith(cues[0].quote) && /^[呢吗]?[?。!]?$/.test(text.slice(cues[0].quote.length))) return hits;
    const evidence = lexicalHits(index, text, query, eligible);
    const shared = new Map();
    for (const [i, hit] of hits) {
        if (hit.reason !== 'shared' || !evidence.has(i)) continue;
        const alias = hit.words[0].toLowerCase();
        shared.set(alias, (shared.get(alias) || 0) + 1);
    }
    for (const [i, lex] of evidence) {
        const prev = hits.get(i);
        if (prev?.priority) {
            prev.score = lex.score;
            if (lex.reason !== 'partial') prev.words.push(...lex.words);
        } else if (prev?.reason === 'shared' && shared.get(prev.words[0].toLowerCase()) === 1) {
            record(i, 'resolved', [...prev.words, ...lex.words], lex.score);
        } else if (lex.reason !== 'partial' || !prev) {
            record(i, lex.reason, lex.words, lex.score);
        }
    }
    return hits;
}

// Index a job only when the profile attributes it to its subject. Claims
// about a visitor, a relative or a former post must not create a link.
// Try the post alone first. In "职业：夜班管理员" the shift is not a venue.
const JOB = /^(?:(?:是|现任|担任|在)?([\u3400-\u9fff]{2,18}?)(?:的|担任)?)??(夜班|白班|日班)?(?:(老板娘?|掌柜|店主|店长|负责人|经理|馆长|院长|校长|掌门)|接待员|前台|柜员|值班员|医师|医生|护士|守卫队长|守卫|门卫|售票员|管理员|服务员)$/;
const ASSIGNMENT = /^(?:(?:负责)?(经营|掌管|管理)着?|常驻|驻守|就职于|任职于)([\u3400-\u9fff]{2,18})$/;
const NIGHT = /深夜|午夜|半夜|夜间|夜里|夜晚|晚上|入夜|夜班|凌晨|夜幕降临|夜色?(?:已经?|渐)?深|天色已晚/;
const DAY = /清晨|早晨|早上|上午|中午|午后|下午|白天|白班|日班/;
const INACTIVE = /曾任|前任|原任|不再|离职|辞职|退休|卸任|调离|调走|迁往|离开|不在|外出|在外地|休假|去世|身亡|停职|闭店|歇业/;
const HISTORY = /^[ \t>*#-]*(?:【|\[)?(?:过往经历|早年经历|过去经历|历史经历)(?:[】\]]|:)/;
const INDIRECT = /曾|过去|以前|当年|从前|原来|已故|听说|据说|计划|打算|亲属|家属|父亲|母亲|父母|朋友|兄弟|姐妹|丈夫|妻子|儿子|女儿|[的之](?:父|母|兄|弟|姐|妹|子|女|妻|夫)|离任|前任|前往|[访游顾常旅过住来]客|客人|来宾|参观者|路过|到访/;
const PAST_POST = /^(?:前(?!台)|原任|原职)/;

function inactive(body) {
    return INACTIVE.test(body) && body.split(/[\n;]/).some(line => !HISTORY.test(line) && INACTIVE.test(line));
}

// Keep fields together only for a single subject. Never join the workplace
// of one person with a second person's duties on a shared roster.
const PROFILE_FIELD = /(?:^|[\n;])[ \t>*#-]*(?:【|\[)?(姓名|身份|职务|职业|职位|工作地点|工作单位|任职地点|任职单位|工作职责|职责|班次)[ \t*]*(?:[】\]][ \t]*:?|:)[ \t*]*([^\n。;!?]{1,96})/g;
function profileFields({ body, title }) {
    const fields = {};
    if (!/[:】\]]/.test(body)) return fields;
    for (const [, key, raw] of body.matchAll(PROFILE_FIELD)) {
        const value = raw.trim();
        const field = key === '姓名' ? 'name' : key.endsWith('职责') ? 'task' : key === '班次' ? 'shift'
            : key.endsWith('地点') || key.endsWith('单位') ? 'place' : 'post';
        if (field === 'name' && value !== title) return null;
        if (fields[field] && (field === 'name' || fields[field] !== value)) return null;
        fields[field] = value;
    }
    return fields;
}

function readDuty(row, fields = profileFields(row)) {
    const { title, body, label } = row;
    if (!title || !fields || (!label && !body.includes(title))) return;
    let line = fields.post ?? body.split(/[。;!?\n]/, 1)[0];
    if (line.startsWith(title)) line = line.slice(title.length).replace(/^[,、:\s]+/, '');
    const [head, next = ''] = line.split(',', 2).map(part => part.trim());
    const job = JOB.exec(head);
    const assignment = !job && ASSIGNMENT.exec(head);
    // An unfamiliar trade needs a named subject, separate explicit fields
    // and a matching service. A title alone cannot supply those facts.
    const needsTask = !job && !assignment;
    if (needsTask && !(fields.name && fields.place && fields.task && fields.post === head
        && /^[\u3400-\u9fff]{2,8}$/.test(head) && !head.includes('的') && !PAST_POST.test(head) && !INDIRECT.test(head))) return;
    if (inactive(body) || /曾经|从前|以前/.test(head)) return;
    const place = job?.[1] || assignment?.[2] || fields.place;
    if (!place || (fields.place && place !== fields.place) || /是|曾|担任|任职|认识|的(?:父|母|兄|弟|姐|妹)/.test(place)) return;
    const owner = Boolean(job?.[3] || assignment?.[1]);
    const task = fields.task || (/^(?:负责|主管|主要负责)|值守|值班/.test(next) ? next : '');
    const hours = [needsTask ? head : job?.[2], fields.shift, !owner && task].filter(Boolean).join(' ');
    const night = NIGHT.test(hours), day = DAY.test(hours);
    if ((night && day) || (!owner && !task && !night && !day)) return;
    return { place, head, task, shift: night ? NIGHT : day ? DAY : null, owner, needsTask, hours: fields.shift,
        workplace: fields.place && !head.includes(place) ? place : '' };
}

const OUTSIDE = /^(?:外|对面|附近|旁|周围|门口|门前|隔壁|不|没|分店|分号)/;
const VENUE = /(?:[馆店局楼堂室所园院坊场宫房居街城厅库镇村宅门山殿部桥区港社舍岛关巷路屋苑庄墅站庙国厂营府校阁市台行派号会班家]|公寓|公司|大学|码头|酒吧|集团|中心|营地|基地|渡口|客栈)(?: |$)/;
const ROLE = /(?:[师匠长员官工士卫医警主厨]|掌柜|经理|主管|主任|负责人|老板娘?|前台|掌门|医生|护士|保安|助手|管家|守门人)$/;
const ROSTER_LINE = /^[ \t]*[-*•][ \t]*([\u3400-\u9fff]{2,5})[ \t]*:[ \t]*([\u3400-\u9fff]{3,36})(?![\u3400-\u9fff])/gm;
function indexDuties({ rows, buckets }) {
    const places = new Map();
    const profiles = new Set(), rosters = [];
    const siteAt = (text, row) => {
        const site = buckets.get(text[0])?.find(a => a.title && a.name.length >= 2 && text.startsWith(a.name));
        const other = rows[site?.i];
        if (other && other !== row && other.world === row.world && !/姓名\s*[:】\]]/.test(other.body)
            && (VENUE.test(other.names) || /(?:^|\n)\s*(?:地址|地理位置|场所类型)\s*:/.test(other.body))) return site.name;
    };
    function add(place, job) {
        if (!places.has(place)) places.set(place, []);
        places.get(place).push(job);
    }
    for (const [i, row] of rows.entries()) {
        const fields = profileFields(row);
        const job = readDuty(row, fields);
        if (job) {
            add(job.place, { i, ...job });
            continue;
        }
        // A named profile can describe an activity without a job title.
        // Bind only an explicit locative to a known venue. An activity
        // always needs matching action words in the current request.
        if (!fields?.name) {
            if (fields && /(?:^|\n)[ \t]*[-*•]/.test(row.body)) rosters.push(i);
            continue;
        }
        if (fields.place || fields.post || inactive(row.body)) continue;
        profiles.add(i);
        if (!row.body.includes('在')) continue;
        for (const line of row.body.split(/[。;!?\n]/)) {
            if (HISTORY.test(line) || INDIRECT.test(line.split(',', 1)[0])) continue;
            const clause = line.slice(line.indexOf(':') + 1).trim();
            const focus = clause.startsWith(row.title) ? clause.slice(row.title.length) : clause;
            const at = /^(?:他|她)?(?:通常|经常|常常|长期|每天|平时|常)?在([\u3400-\u9fff]{4,64})/.exec(focus)?.[1];
            if (!at) continue;
            const site = siteAt(at, row);
            if (!site) continue;
            const task = at.slice(site.length).replace(/^(?:里|内)/, '');
            if (task.length < 2 || task.startsWith('的') || OUTSIDE.test(task)) continue;
            add(site, { i, head: '在' + at, task, needsTask: true, reason: 'activity' });
        }
    }
    // Existing book directories sometimes give a more precise role than
    // standalone job fields. Require the very same phrase in the named
    // profile. The roster itself is never added by this rule.
    for (const source of rosters) {
        const roster = rows[source];
        const members = new Set(), links = [];
        for (const [, name, head] of roster.body.matchAll(ROSTER_LINE)) {
            const named = buckets.get(name[0])?.filter(a => a.title && a.name === name && rows[a.i].world === roster.world);
            if (named?.length !== 1) continue;
            const i = named[0].i;
            members.add(i);
            if (!profiles.has(i) || INDIRECT.test(head) || INACTIVE.test(head)) continue;
            const place = siteAt(head, roster);
            if (!place) continue;
            const task = head.slice(place.length).replace(/^的/, '');
            if (task.length < 2 || OUTSIDE.test(task) || PAST_POST.test(task)) continue;
            const confirmed = rows[i].body.split(/[。;!?\n]/).some(line => {
                const at = line.indexOf(head);
                if (at < 0 || HISTORY.test(line)) return false;
                // Keep the subject and any kinship suffix, ignore later clauses.
                const end = line.indexOf(',', at);
                return !INDIRECT.test(end < 0 ? line : line.slice(0, end));
            });
            if (!confirmed) continue;
            const night = NIGHT.test(task), day = DAY.test(task);
            if (night && day) continue;
            const shift = night ? NIGHT : day ? DAY : null;
            // A matching affiliation alone needs a local task. Only a
            // recognizable post may qualify on an arrival without a task.
            links.push({ i, place, head, task, shift, source, needsTask: !ROLE.test(task), reason: 'roster' });
        }
        if (members.size >= 2) for (const link of links) add(link.place, link);
    }
    return places;
}

const ARRIVAL = /(?:^|,)\s*(?:我们|我|你|他们|她们|他|她)?(?:终于|总算|刚刚|刚|已经|正|缓缓)?((?:推门走进|走进|进了|进入|踏入|步入|跨进|抵达|回到|来到|走到|到达|到了|站在|身处|在|推开|拉开)了?)([\u3400-\u9fff]{2,36})/;
const ENTER_DOOR = /^(?:我|我们|你|他|她)?(?:推开门|推门|开门)(?:走进去|走了进去|进去|进入|而入)[。!！]?$/;
const OFF_SCENE = /听说|据说|传闻|听闻|回忆|回想|曾经|昨天|明天|明年|明晚|下周|假如|如果|要是|梦见|[“”「」『』"]/;
const EXIT = /离开|走了?出|退了?出|出来了|走回|转身离去|回家了|去了|前往|转场|停业|歇业|关门|闭店|没进去|没进门|人去楼空|空无一人|(?:一个人|一人)(?:也|都)?没(?:有|在)|(?:里面|屋里|室内|店内|大厅|大堂)没人/;
const INSIDE = /^(?:$|的?(?:[一二三四五六七八九十]楼)?(?:前台|柜台|大堂|大厅|里|内)|买|卖|找|询问|办理|借|取|看|点餐)/;

function sceneText(message) {
    return message.trimEnd().slice(-180).normalize('NFKC').replace(/^\*{1,2}([^*]+)\*{1,2}$/, '$1').trim();
}

// A short request may borrow the immediately preceding arrival, never
// an older mention. Only its own service words will count as evidence.
function requestText(text) {
    if (!text || text.length > 64) return;
    const request = text.replace(/^[“「『"]([^“”「」『』"]+)[”」』"]$/, '$1');
    if (OFF_SCENE.test(request) || EXIT.test(request) || TOPIC_CHANGE.test(request)
        || /[。!?]\s*\S|不想|不需要|别再|不要|不用|取消|换个|另一个|(?:到|去|(?<!现)在|往)(?!柜台|前台|大堂|侧门|这里|这儿|哪|找|问|办|买|取|还|借)[\u3400-\u9fff]{2,}/.test(request)) return;
    if (/请|帮|麻烦|想|我要|我来|我去|我把|办理|找人|可以|能否|能不能|在哪|怎么|[?]$/.test(request)) return request;
}

function arrival(text, door, request) {
    const parts = text.split(/(?<=[。!?])|\n/).map(s => s.trim()).filter(Boolean);
    const last = parts.at(-1) || '';
    const prior = parts.at(-2) || '';
    // A short interior description may follow the arrival. Never reuse a
    // location across a change of subject or a movement away from it.
    const depth = door || request ? 1 : 0;
    const interior = !depth && /^(?:里面|屋里|屋内|室内|店内|大堂|大厅|门内|院内)/.test(last) && last.length <= 36;
    if (interior && (OFF_SCENE.test(last) || EXIT.test(last) || TOPIC_CHANGE.test(last) || ARRIVAL.test(last) || last.includes('?'))) return;
    if (!depth && prior && !interior && !ARRIVAL.test(last)) request = requestText(last);
    const carry = interior || (!depth && request);
    const sentence = carry ? prior : last;
    if (!sentence || sentence.length > 120 || OFF_SCENE.test(sentence) || sentence.includes('?')) return;
    const start = sentence.match(NIGHT) || sentence.match(DAY);
    const clause = start?.index === 0 ? sentence.slice(start[0].length) : sentence;
    const action = ARRIVAL.exec(clause);
    if (!action || /打算|准备|计划|将要/.test(clause.slice(0, action.index))) return;
    const [, verb, target] = action;
    const after = clause.slice(action.index + action[0].length);
    if (/,(?:我|我们|他|她|你)?(?:又|再|接着|随后)?(?:走进|进入|抵达|来到|回到|走到)/.test(after)) return;
    const opening = /^(?:推开|拉开)/.test(verb);
    const step = opening && after.match(/^,?(?:我|他|她)?(?:走|跨|迈|踏)了?进去/)?.[0];
    if (opening && !step) return;
    const boundary = door ? /^的?(?:门口|门前|入口处?)$/ : opening ? /^的?(?:大|房|木|店)?门$/ : INSIDE;
    // Ignore times in other topics (for example asking about night prices).
    let clock = sentence.slice(0, sentence.length - after.length - target.length - verb.length);
    if (!carry && prior.length <= 14 && /^(?:此时|这时|现在)?(?:已是|已近|正值)?了?[。!]?$/.test(prior.replace(NIGHT, '').replace(DAY, ''))) {
        clock += ' ' + prior;
    }
    clock += ' ' + (after.match(/,(?:此时|这时|眼下|已是|已近|正值)[^,。!?]{1,10}/)?.[0] || '');
    const night = clock.match(NIGHT)?.[0], day = clock.match(DAY)?.[0];
    if (night && day) return;
    return { target, verb, after, boundary, time: night || day, depth, door: door || step, request };
}

function matchScene(index, messages, eligible, hits) {
    const text = sceneText(messages[0]);
    let cue = arrival(text);
    if (!cue && messages[1] && ![...hits.values()].some(hit => hit.priority)) {
        const door = ENTER_DOOR.test(text) && text;
        const request = !door && requestText(text);
        if (door || request) cue = arrival(sceneText(messages[1]), door, request);
    }
    if (!cue) return;
    const { target, verb, after, time, depth, door, request } = cue;
    const duties = index.duties ??= indexDuties(index);
    if (!duties.size) return;
    // Match the longest complete venue. It may be pinned or defined only
    // inside a profile. Use a literal alias only if it has a single owner.
    for (let length = Math.min(18, target.length); length >= 2; length--) {
        const suffix = target.slice(length);
        if (!cue.boundary.test(suffix)) continue;
        const place = target.slice(0, length);
        const anchors = index.buckets.get(place[0])?.filter(a => a.name === place) || [];
        if (anchors.length > 1) return;
        const anchor = anchors[0]?.i;
        const location = index.rows[anchor];
        if (location && eligible && !eligible.has(location.key)) return;
        const pool = duties.get(location?.title || place) ?? duties.get(place);
        if (!pool) {
            if (location) return;
            continue;
        }
        // Without punctuation ARRIVAL captures the action as part of target.
        // Check everything after the actual place, even for a later request.
        const rest = suffix + after;
        if (EXIT.test(rest)) return;
        const tail = request || rest.replace(/^(?:,|\s)+/, '').split(',', 1)[0];
        if (/不想|不要|不用|不必|无需|取消|不需要/.test(tail)) return;
        const words = Array.from(terms(tail), ([word,, support]) => !support && word)
            .filter(word => word && !/负责|办理|值班|值守|主管|想要|可以|帮忙|请问|找人/.test(word));
        const leaders = new Map();
        let score = 0;
        for (const job of pool) {
            const row = index.rows[job.i];
            if (eligible && (!eligible.has(row.key) || (job.source != null && !eligible.has(index.rows[job.source].key)))) continue;
            if (job.reason && location && location.world !== row.world) continue;
            if (hits.get(job.i)?.priority) return;
            if (job.shift && (!time || !job.shift.test(time))) continue;
            const service = words.find(word => job.task.includes(word));
            if ((request || job.needsTask) && !service) continue;
            // Explicit responsibility outranks a shift, then general management.
            const strength = (job.shift ? 2 : 0) + (service ? 3 : 0) || (job.owner ? 1 : job.reason === 'roster' ? .5 : 0);
            if (!strength || strength < score) continue;
            if (strength > score) leaders.clear();
            score = strength;
            leaders.set(job.i, { job, service });
        }
        const action = verb + (door ? target : place);
        if (leaders.size !== 1) {
            for (const [i, { job, service }] of leaders) {
                hits.set(i, { reason: 'sceneTie', words: [action, service, job.head].filter(Boolean), depth, priority: 0, score: 0 });
            }
            return;
        }
        const { job, service } = leaders.values().next().value;
        if (depth && location && !hits.get(anchor)?.priority) {
            hits.set(anchor, { reason: request ? 'venue' : 'door', words: [action, request ? service : door],
                depth, priority: request ? .25 : .75, score: 0 });
        }
        const visit = [job.shift && time, action].filter(Boolean);
        const intent = [door, service].filter(Boolean);
        const profile = [job.workplace, job.head, job.hours, !job.reason && service && job.task].filter(Boolean);
        hits.set(job.i, { reason: job.reason || 'scene', roster: index.rows[job.source]?.key,
            proof: { visit, intent, profile }, words: [...visit, ...intent, job.workplace, job.head].filter(Boolean),
            depth, priority: .5, score });
        return;
    }
}

// These are relationship terms, never extra keywords on every character.
const RELATIONS = {
    母亲: '妈妈 老妈 娘亲 阿娘 母后 母妃 母上大人 母上 额娘 妈 娘 mother mom mum mommy',
    父亲: '爸爸 老爸 爹爹 阿爹 父皇 父王 父君 父上大人 父上 阿玛 爹 爸 father dad daddy', 家长: '父母 双亲 爸妈 爹娘 parents parent',
    生母: '亲生母亲 亲妈', 生父: '亲生父亲 亲爸', 继母: '后妈', 继父: '后爸', 养母: '', 养父: '',
    女儿: '闺女 daughter', 儿子: 'son', 孩子: '子女 小孩 child',
    姐姐: '老姐 阿姐 长姐 姐 皇姐', 哥哥: '老哥 阿兄 兄长 哥 皇兄', 妹妹: '老妹 小妹', 弟弟: '老弟 小弟',
    祖母: '奶奶 祖母大人 皇祖母', 祖父: '爷爷 皇祖父', 外祖母: '外婆 姥姥', 外祖父: '外公 姥爷',
    祖父母: '', 外祖父母: '', 孙女: '', 孙子: '', 外孙女: '', 外孙: '外孙子',
    姑姑: '姑妈 姑母', 叔叔: '叔父 小叔', 伯父: '大伯 伯伯', 舅舅: '舅父', 姨妈: '姨母 阿姨 小姨',
    侄子: '侄儿', 侄女: '', 外甥: '', 外甥女: '', 表姐: '', 表哥: '', 表妹: '', 表弟: '', 堂姐: '', 堂哥: '', 堂妹: '', 堂弟: '',
    岳父: '岳丈', 岳母: '', 公公: '', 婆婆: '', 嫂子: '嫂嫂', 姐夫: '', 妹夫: '', 弟媳: '', 姑父: '', 舅妈: '', 姨父: '',
    妻子: '老婆 夫人 娘子 wife', 丈夫: '老公 夫君 husband', 老师: '恩师', 学生: '', 师父: '师尊 师傅', 徒弟: '弟子 徒儿',
    爱人: '恋人 伴侣 情侣 lover partner', 男友: '男朋友 boyfriend', 女友: '女朋友 girlfriend',
    道侣: '', 婚约对象: '', 未婚妻: 'fiancée', 未婚夫: 'fiancé',
    前任: '前恋人 前伴侣 ex', 前男友: '前男朋友', 前女友: '前女朋友', 前夫: '', 前妻: '', 前道侣: '',
    暗恋对象: '暗恋的人', 暗恋者: '',
    初拥者: '', 初拥对象: '', 血族始祖: '',
};
const relatives = new Map(Object.entries(RELATIONS).flatMap(([role, names]) =>
    [role, ...names.split(' ').filter(Boolean)].map(word => [word, role])));
const relationWord = new RegExp([...relatives.keys()].sort((a, b) => b.length - a.length)
    .map(word => /^[a-z]/.test(word) ? `\\b${word}\\b` : word).join('|'), 'i');
const roleEnd = new RegExp(`(${relationWord.source})$`, 'i');
function mentionPattern(extra) {
    // Custom terms are short, literal Han strings validated at extraction.
    const prefix = [...extra].sort((a, b) => b.length - a.length).map(term => term + '|').join('');
    return new RegExp(`([我你]的?|\\b(?:my|your)\\s+)?(${prefix}${relationWord.source})`, 'gi');
}
const mentions = mentionPattern([]);
export const personName = /^(?=.{2,36}$)(?:[\u3400-\u9fff]{2,5}|[\u3400-\u9fff]+(?:·[\u3400-\u9fff]+){1,3}|\p{Script=Latin}+(?:[ ’'-]\p{Script=Latin}+)*)$/u;
const parentType = role => /^(?:母亲|[生继养]母)$/.test(role) ? '母亲'
    : /^(?:父亲|[生继养]父)$/.test(role) ? '父亲' : role === '家长' ? role : '';
const genderOf = role => /^(?:母亲|[生继养岳]母|外?祖母|外?孙女|[表堂][姐妹]|姐姐|妹妹|女儿|妻子|姑姑|姨妈|侄女|外甥女|婆婆|嫂子|弟媳|舅妈|前?女友|未婚妻|前妻)$/.test(role) ? '女'
    : /^(?:父亲|[生继养岳姑姨]父|外?祖父|孙子|外孙|[表堂][哥弟]|哥哥|弟弟|儿子|丈夫|舅舅|叔叔|伯父|侄子|外甥|公公|姐夫|妹夫|前?男友|未婚夫|前夫)$/.test(role) ? '男' : '';
const partnerRole = /^(?:爱人|男友|女友|妻子|丈夫|道侣)$/;
const engaged = /^(?:婚约对象|未婚夫|未婚妻)$/;
const formerPartner = /^(?:前任|前男友|前女友|前夫|前妻|前道侣)$/;
const familyRole = role => (genderOf(role) && !partnerRole.test(role) && !engaged.test(role) && !formerPartner.test(role))
    || ['家长', '孩子', '祖父母', '外祖父母'].includes(role);
const breakup = /^(?:但|然而|后来|随后|最终|现在|如今|双方|两人|我们|还是|现|早|就|已|经|却|又|都|正式|和平|[。；，,;！!\s])*(分手|离婚|分开|分道扬镳|解除[了过]?(?:婚约|伴侣关系|道侣关系)|退婚)/;

// A reunion must continue the same subject immediately. Do not use a later
// partner's story to revive a relationship, or assume a marriage was restored.
export function partnerEvidence(source, quote) {
    const at = source.indexOf(quote);
    if (at < 0) return quote;
    const next = source.slice(at + quote.length, at + quote.length + 80);
    const end = breakup.exec(next);
    if (!end) return quote;
    const reunion = /^了?(?:之后|以后|后(?!来)|[。；，,;！!\s]+)(?:但|后来|随后|我们|两人|双方|又|重新|终于|[，,\s])*(复合|复婚)了?(?=[。；，,;！!\s]|$)/.exec(next.slice(end[0].length));
    if (!reunion || (end[1] === '离婚' ? reunion[1] !== '复婚' : !/^(分手|分开)$/.test(end[1]))) return null;
    const update = end[0] + reunion[0];
    return breakup.test(next.slice(update.length)) ? null : quote + update;
}
const groups = {
    家长: ['母亲', '父亲'], 祖父母: ['祖母', '祖父'], 外祖父母: ['外祖母', '外祖父'],
    孩子: ['女儿', '儿子'], 年长手足: ['姐姐', '哥哥'], 年幼手足: ['妹妹', '弟弟'],
    父亲的兄弟: ['叔叔', '伯父'],
};
const reverseGroup = {
    女儿: '家长', 儿子: '家长', 孩子: '家长', 孙女: '祖父母', 孙子: '祖父母', 外孙女: '外祖父母', 外孙: '外祖父母',
    妹妹: '年长手足', 弟弟: '年长手足', 姐姐: '年幼手足', 哥哥: '年幼手足',
};

function inverse(role, sex) {
    if (role === '爱人' || role === '道侣' || role === '前道侣') return role;
    if (formerPartner.test(role)) return '前任';
    if (engaged.test(role)) return !sex ? '婚约对象' : sex === '女' ? '未婚妻' : '未婚夫';
    if (role === '暗恋对象') return '暗恋者';
    if (role === '暗恋者') return '暗恋对象';
    if (role === '男友' || role === '女友') return !sex ? '爱人' : sex === '女' ? '女友' : '男友';
    if (role === '妻子' || role === '丈夫') return !sex ? '爱人' : sex === '女' ? '妻子' : '丈夫';
    if (role === '初拥对象') return '初拥者';
    if (role === '初拥者') return '初拥对象';
    if (role === '学生') return '老师';
    if (role === '徒弟') return '师父';
    if (role === '老师') return '学生';
    if (role === '师父') return '徒弟';
    const group = parentType(role) ? '孩子' : reverseGroup[role];
    if (group) return sex ? groups[group][sex === '女' ? 0 : 1] : group;
    if (!sex) return;
    if (/^祖[父母]$/.test(role)) return sex === '女' ? '孙女' : '孙子';
    if (/^外祖[父母]$/.test(role)) return sex === '女' ? '外孙女' : '外孙';
    if (/^侄[子女]$/.test(role)) return sex === '女' ? '姑姑' : '父亲的兄弟';
    if (/^外甥女?$/.test(role)) return sex === '女' ? '姨妈' : '舅舅';
    if (/^(姑姑|伯父|叔叔)$/.test(role)) return sex === '女' ? '侄女' : '侄子';
    if (/^(舅舅|姨妈)$/.test(role)) return sex === '女' ? '外甥女' : '外甥';
    if (/^[堂表]/.test(role)) return role[0] + (/[哥姐]/.test(role) ? sex === '女' ? '妹' : '弟' : sex === '女' ? '姐' : '哥');
}

// Read complete assertions about one subject. Keep the user's literal tokens
// here without evaluating macros or adding them to ordinary text search.
function personRef(raw, { user, char }) {
    const name = raw.trim();
    if (!name) return '';
    if (/^(?:\{\{\s*user\s*\}\}|<user>|user|主角)$/i.test(name) || name === user) return '主角';
    if (/^(?:\{\{\s*char\s*\}\}|<char>|本角色)$/i.test(name)) return char || '';
    return personName.test(name) && !/[的我你她他]/.test(name) ? name : '';
}

// Admit an unfamiliar title only where a profile explicitly identifies a
// person as someone's X. Unknown roles have no implicit opposite direction.
const humanSuffix = '[人者师士女男侍仆卫官使徒伴友属臣将主客长]';
const titlePattern = new RegExp(`^[\\u3400-\\u9fff]{1,11}${humanSuffix}$`);
const possibleTitle = new RegExp(`的[\\u3400-\\u9fff]{1,11}${humanSuffix}`);
const customRole = term => titlePattern.test(term) && !/[的我你他她了是]|曾经|以前|假冒|冒充/.test(term);

function relationshipPair(value, field, title) {
    // Normalize a short English assertion to the same two ends as a
    // Chinese profile. Keep the input wording in the inspector.
    const child = /^my (\w+) is (.+)$/i.exec(value);
    if (child) return ['我', child[1].toLowerCase(), child[2]];
    const parent = /^(.+?) (?:am|is) (.+?)[’']s (\w+)$/i.exec(value);
    if (parent) return [parent[2], parent[3].toLowerCase(), /^i$/i.test(parent[1]) ? '我' : parent[1]];
    const pair = value.split(/\s*[是:]\s*/);
    if (pair.length === 1 && field) pair.unshift(title);
    if (pair.length !== 2) return;
    // “我的女儿是甲” and “甲是我的女儿” contain the same assertion.
    for (const side of [0, 1]) {
        const split = pair[side].indexOf('的');
        if (split > 0) {
            const term = pair[side].slice(split + 1).trim();
            if (relatives.has(term) || customRole(term)) return [pair[side].slice(0, split).trim(), term, pair[1 - side]];
            continue;
        }
        const term = roleEnd.exec(pair[side]);
        if (!term) continue;
        const owner = pair[side].slice(0, term.index).replace(/的\s*$/, '').trim();
        if (owner || value.includes(':')) return [owner || title, term[0].toLowerCase(), pair[1 - side]];
    }
}

export function hasLiteralRelation(line) {
    const pair = relationshipPair(line.normalize('NFKC'), false, '');
    return !!pair && relatives.has(pair[1]);
}

function profileRelations(row, context, unique) {
    const { title, source } = row;
    if (!source || !personName.test(title) || !(row.suggestions?.length || relationWord.test(source) || /(?:是|身份|关系)[^。！？\n]{1,40}的/.test(source))) return [];
    const text = profileText(source);
    const statements = [];
    let sex, identity, named;
    for (const raw of text.split(/[，,。；;！!.\n]/)) {
        // Skip prose that cannot contain a field or an assertion. Preserve
        // reporting clauses since they can invalidate the following text.
        if (!/[是:：】\]］\uff21-\uff5a]|\b(?:is|am)\b|(?:说|问|假如|如果|传闻|声称|例如)\s*$/i.test(raw)) continue;
        const original = raw.trim();
        const part = original.normalize('NFKC').replace(/^[>*#•-]+\s*/, '').replace(/\s+/g, ' ');
        if (/(?:说|问|假如|如果|据说|传闻|声称|例如)[:\s]*$/.test(part)) return [];
        const field = /^(?:【|\[)?(姓名|性别|身份|关系|亲属|家庭关系|name|gender|sex|role)\s*(?:[】\]]:?|:)\s*(.*)$/i.exec(part);
        if (!field && /:$/.test(part)) return [];
        if (field && /^(?:姓名|name)$/i.test(field[1])) {
            if (named || field[2] !== title) return [];
            named = true;
        } else if (field && /^(?:性别|gender|sex)$/i.test(field[1])) {
            const gender = /^([男女])性?$/.exec(field[2])?.[1] || (/^female$/i.test(field[2]) ? '女' : /^male$/i.test(field[2]) ? '男' : '');
            if (sex && sex !== gender) return [];
            if (gender) { sex = gender; identity = original; }
        } else if (relationWord.test(part) || part.includes('的')) {
            statements.push({ value: field?.[2] ?? part, original, field: !!field });
        }
    }
    if (!row.plainTitle && !named) return [];
    const self = name => name === '我' || name === title;
    const facts = [];
    for (const { value, original, field } of statements) {
        // A new declaration names its own partner. Do not revive a prior
        // relationship based on a reunion with somebody else.
        const current = value.replace(/^(?:现在|如今|目前)我(?:又|仍然|仍|依然)?(?=是)/, '我');
        const pair = relationshipPair(current, field, title);
        if (!pair) continue;
        const [left, term, right] = pair;
        const role = relatives.get(term) || (customRole(term) && term);
        if (!role || self(left) === self(right)) continue;
        const evidence = partnerRole.test(role) || engaged.test(role) ? partnerEvidence(text, original) : original;
        if (!evidence) continue;
        const reverse = self(left);
        const owner = personRef(reverse ? right : left, context);
        if (!owner || owner === personRef(title, context)) continue;
        if (reverse && owner !== '主角' && (named || row.literalTitle)) {
            facts.push({ owner: personRef(title, context), target: owner, role, profile: [evidence], score: 3 });
        }
        const result = reverse ? inverse(role, sex) : role;
        if (!result || (sex && genderOf(result) && genderOf(result) !== sex)) continue;
        const profile = [evidence];
        if (reverse && identity && genderOf(result)) profile.push(identity);
        facts.push({ owner, role: result, profile, score: groups[result] ? 1 : reverse ? 2 : 3 });
    }
    // A suggestion must pass the same identity, gender and uniqueness checks.
    if (unique) for (const hint of row.suggestions || []) {
        const owner = personRef(hint.owner, context);
        const role = relatives.get(hint.role) || hint.role;
        if (!owner || owner === personRef(title, context) || (sex && genderOf(role) && genderOf(role) !== sex)) continue;
        if (facts.some(f => f.owner === owner && f.profile.some(part => hint.profile[0].includes(part)))) continue;
        facts.push({ ...hint, owner, role });
    }
    return facts;
}

function indexRelations({ rows }, context) {
    const byOwner = new Map(), extra = new Set(), profiles = new Map();
    for (const [i, row] of rows.entries()) {
        if (!row.title) continue;
        if (!profiles.has(row.world)) profiles.set(row.world, new Map());
        const names = profiles.get(row.world);
        names.set(row.title, names.has(row.title) ? null : i);
    }
    for (const [source, row] of rows.entries()) {
        const facts = profileRelations(row, context, profiles.get(row.world)?.get(row.title) === source);
        for (const fact of facts) {
            let i = source;
            if (fact.target) {
                i = profiles.get(row.world)?.get(fact.target);
                if (i == null) continue;
                fact.source = source;
            }
            if (!relatives.has(fact.role) && !groups[fact.role]) extra.add(fact.role);
            if (!byOwner.has(fact.owner)) byOwner.set(fact.owner, new Map());
            const byRole = byOwner.get(fact.owner);
            const type = parentType(fact.role);
            const keys = new Set([fact.role, ...(groups[fact.role] || [])]);
            if (type) { keys.add(type); keys.add('家长'); }
            if (/^外?祖[父母]$/.test(fact.role)) keys.add(fact.role.startsWith('外') ? '外祖父母' : '祖父母');
            if (/^(女儿|儿子)$/.test(fact.role)) keys.add('孩子');
            if (partnerRole.test(fact.role)) keys.add('爱人');
            if (formerPartner.test(fact.role)) keys.add('前任');
            if (engaged.test(fact.role)) keys.add('婚约对象');
            for (const key of keys) {
                if (!byRole.has(key)) byRole.set(key, []);
                byRole.get(key).push({ i, fact });
            }
        }
    }
    return { user: context.user, char: context.char, byOwner, profiles, pattern: extra.size ? mentionPattern(extra) : mentions };
}

// Only these kinship compositions have a definite meaning. Look up both
// original edges, never recurse on derived edges or inject the intermediate.
const viaParent = {
    叔叔: ['父亲', '弟弟'], 伯父: ['父亲', '哥哥'], 姑姑: ['父亲', '姐姐', '妹妹'],
    舅舅: ['母亲', '哥哥', '弟弟'], 姨妈: ['母亲', '姐姐', '妹妹'],
    祖父: ['父亲', '父亲'], 祖母: ['父亲', '母亲'], 外祖父: ['母亲', '父亲'], 外祖母: ['母亲', '母亲'],
    祖父母: ['父亲', '家长'], 外祖父母: ['母亲', '家长'],
};

function candidatesFor({ rows, relations }, { owner, role, step: specified }, eligible) {
    const candidates = new Map();
    const allowed = i => i == null || !eligible || eligible.has(rows[i].key);
    const valid = edge => allowed(edge.i) && allowed(edge.fact.source);
    const add = (i, fact) => {
        if (!candidates.has(i) || candidates.get(i).score < fact.score) candidates.set(i, fact);
    };
    const direct = relations.byOwner.get(owner);
    // “姨妈” alone cannot prove which one is the mother's older sister.
    const ambiguousStep = specified && viaParent[role].length > 2;
    for (const edge of ambiguousStep ? [] : direct?.get(role) || []) {
        if (!valid(edge)) continue;
        // “My child is X” is weaker than an explicit mother/father fact,
        // including one recorded on X's own profile.
        if (edge.fact.role === '家长' && role !== '家长' && direct.get('家长').some(other =>
            other.i === edge.i && other.fact.role !== '家长' && valid(other))) continue;
        add(edge.i, edge.fact);
    }
    if (!viaParent[role]) return candidates;
    const [side, ...steps] = viaParent[role];
    for (const parent of direct?.get(side) || []) {
        if (parentType(parent.fact.role) !== side || !valid(parent)) continue;
        const { title, world } = rows[parent.i];
        const names = relations.profiles.get(world);
        if (names?.get(title) !== parent.i) continue;
        const family = relations.byOwner.get(title);
        for (const step of steps) {
            if (specified && step !== specified) continue;
            for (const edge of family?.get(step) || []) {
                const relative = rows[edge.i];
                if (!valid(edge) || relative.world !== world || names.get(relative.title) !== edge.i
                    || relative.title === owner || relative.title === relations.user || edge.i === parent.i) continue;
                if (edge.fact.role !== step && parentType(edge.fact.role) !== step && step !== '家长') continue;
                const sources = new Set([parent.fact.source, parent.i, edge.fact.source, edge.i]);
                add(edge.i, { role, profile: [...parent.fact.profile, ...edge.fact.profile], score: 1.5,
                    initialized: parent.fact.initialized || edge.fact.initialized,
                    sources: [...sources].filter(i => i != null).map(i => rows[i].key).join('、') });
            }
        }
    }
    return candidates;
}

// Resolve a local line of dialogue independently of its enclosing message.
// An explicit speaker takes precedence over the card name in group narration.
function dialogue(lead, speaker, context) {
    const tail = lead.trim().replace(/[，,]$/, '').split(/[。！？!?，,\n]/).at(-1).trim();
    const who = name => name === '我' ? speaker : name === '你' ? '主角' : personRef(name, context);
    const said = /^(.*?)(?:(?:对|向|跟)着?(.+?))?(?:笑着|轻声|低声|大声|小声|突然)?(?:说道|问道|喊道|说|道|问|喊|告诉)[:：]?$/.exec(tail);
    if (said) return { from: who(said[1]), to: said[2] ? who(said[2]) : '' };
    const addressed = /^(.+?)(?:问|告诉)(.+?)[:：]?$/.exec(tail);
    if (addressed) return { from: who(addressed[1]), to: who(addressed[2]) };
    if (/[:：]$/.test(tail)) return { from: who(tail.slice(0, -1)), to: '' };
}

function relationCues(index, text, context, depth) {
    if (!relationWord.test(text) && !possibleTitle.test(text) && !index.suggestedRoles.some(term => text.includes(term))) return [];
    if (!index.relations || index.relations.user !== context.user || index.relations.char !== context.char) {
        index.relations = indexRelations(index, context);
    }
    const role = context.roles?.[depth] ?? (depth ? 'a' : 'u');
    const speaker = role === 'u' ? '主角' : role === 'a' ? personRef(context.speakers?.[depth] || context.char || '', context) : '';
    const cues = [];
    const parts = text.split(/([“「『"][^”」』"]*(?:[”」』"]|$))/);
    for (const [i, part] of parts.entries()) {
        const quoted = i % 2 === 1;
        const lead = quoted ? parts[i - 1] : '';
        let said = quoted && dialogue(lead, speaker, context);
        if (quoted && !said) {
            // “我妈妈来了。”小雪说。 A colon instead introduces the next quote.
            const tag = parts[i + 1].split(/[。！？!?，,\n]/, 1)[0].trim();
            if (tag && !/[:：]$/.test(tag)) said = dialogue(tag, speaker, context);
        }
        let previous;
        for (const m of part.matchAll(index.relations.pattern)) {
            const [, prefix, word] = m;
            const before = part.slice(Math.max(0, m.index - 64), m.index).split(/[。!?！？\n]/).at(-1);
            const after = part.slice(m.index + m[0].length);
            // Keep unresolved mentions for filtering only. In particular a
            // literal "妈妈" key cannot decide who "她妈妈" refers to.
            const cue = { owner: '', role: relatives.get(word.toLowerCase()) || word, quote: m[0], word };
            const bare = familyRole(cue.role) && /^[“「『"]?\s*$/.test(before);
            if (prefix || bare || before.endsWith('的') || (before && word.length >= 2)) cues.push(cue);
            const prior = previous?.cue;
            const join = prior && part.slice(previous.end, m.index);
            previous = { cue, end: m.index + m[0].length };
            if (!prefix && join === '的') {
                // Reuse the same finite compositions as “叔叔” and “外婆”.
                // Do not select the parent or follow a third edge.
                const link = Object.entries(viaParent).find(([, [side, ...steps]]) =>
                    side === prior.role && steps.includes(cue.role));
                if (link && prior.owner && !prior.step && !after.startsWith('的')) {
                    cue.owner = prior.owner;
                    cue.step = cue.role;
                    cue.role = link[0];
                    cue.quote = prior.quote + '的' + word;
                }
                prior.owner = '';
                continue;
            }
            if (/不是|并非|不许|别再|不要|没(?:有|见)|假如|如果|冒充|假扮/.test(before)
                || /^(?:的(?:朋友|同事|邻居|家人)|节|桑|们)/.test(after)) continue;
            const speech = quoted ? said : dialogue(before, speaker, context);
            let owner, quote = m[0];
            if (prefix) {
                const first = /^(我|my)/i.test(prefix);
                if (speech) owner = first ? speech.from : speech.to;
                else if (quoted) owner = first && !lead.trim() ? speaker : '';
                else if (!first && /^[^，,]{2,12}[，,]\s*$/.test(before) && !/^(?:这时|此时|今天|忽然|随后|回到家)/.test(before)) {
                    owner = personRef(before.slice(0, -1), context);
                } else owner = first ? speaker : '主角';
            } else if (bare || (!quoted && speech && familyRole(cue.role) && /[，,：:]\s*$/.test(before))) {
                owner = speech ? speech.from : !lead.trim() && speaker;
            } else if (prior?.owner && /^(?:和|与|、)$/.test(join) && familyRole(prior.role) && familyRole(cue.role)) {
                owner = prior.owner;
                quote = prior.quote + join + word;
            } else if (!quoted && word.length >= 2 && !/[说问喊他她]/.test(before)
                && /^(?:我|你).{0,32}(?:想起|想到|看见|看到|见到|遇见|听见|听到)了?$/.test(before)) {
                owner = before.startsWith('我') ? speaker : '主角';
            } else {
                // Treat 小雪妈妈 like 小雪的妈妈 only for a known, complete name.
                // A second named owner starts a new clause in 小雪的妈妈和小雨的妈妈.
                const marked = /(?:的|[’']s )$/i.test(before);
                if (!marked && !(familyRole(cue.role) && word.length >= 2)) continue;
                const clause = prior && /^[和与、]/.test(join) ? join.slice(1) : before;
                const name = clause.replace(/(?:的|[’']s )$/i, '').split(/[，,、：:“「『"\s]|看见|看到|想起|告诉|问|找|见到|提到/).at(-1);
                owner = personRef(name, context);
                if (!marked && !index.relations.byOwner.has(owner)) continue;
                quote = before.slice(before.lastIndexOf(name)) + word;
            }
            cue.owner = owner || '';
            cue.quote = quote;
        }
    }
    return cues;
}

const REACTION = /^(?:我?(?:点了点头|点点头|点头|摇了摇头|摇头)|[她他]呢|我(?:走过去[，,]?)?坐在[她他]旁边|我走到[她他]身边)[。！？!?]?$/;
const standaloneRole = word => relatives.get(word.replace(/^(?:[我你]的?|的|(?:my|your)\s+)/i, '').toLowerCase());

function roleOnly(word, cues) {
    if (!word) return false;
    const bare = word.replace(/^(?:[我你]的?|的|(?:my|your)\s+)/i, '');
    return cues.some(c => c.quote === word || c.word === bare || c.role === standaloneRole(word));
}

function startsNamedPassage(body, phrase) {
    const at = body.indexOf(phrase);
    return at >= 0 && (!at || /[。！？，,；;：:\s]/.test(body[at - 1])) && body[at + phrase.length] !== '的';
}

function matchRelations(index, messages, eligible, hits, context, cues) {
    const current = messages[0];
    let depth = 0;
    if (!cues.length && (context.roles ?? 'ua') === 'ua' && messages[1] && current.length <= 32 && REACTION.test(current)
        && ![...hits.values()].some(h => h.priority || h.reason === 'shared')) {
        const previous = messages[1];
        if (TOPIC_CHANGE.test(previous) || EXIT.test(previous)) return;
        cues = relationCues(index, previous, context, 1);
        const last = previous.trim().replace(/[”」』"]$/, '').split(/(?<=[。！？!?])\s*(?=\S)|\n/).at(-1);
        if (cues.length !== 1 || !cues[0].owner || !last.includes(cues[0].quote)) return;
        const { role, owner } = cues[0];
        if ((current.includes('她') && genderOf(role) === '男') || (current.includes('他') && genderOf(role) === '女')) return;
        const other = scanNames(index, previous, eligible, () => {}).names.some(({ word }) =>
            !roleOnly(word, cues) && personRef(word, context) !== owner);
        if (other) return;
        depth = 1;
    }
    for (const cue of cues) {
        if (!cue.owner) continue;
        const candidates = candidatesFor(index, cue, eligible);
        const tie = candidates.size > 1 && !familyRole(cue.role);
        for (const [i, fact] of candidates) {
            if (hits.get(i)?.priority) continue;
            const visit = [cue.quote], intent = depth ? [current] : [];
            const relation = `${index.rows[i].title}是${cue.owner}的${fact.role}`;
            const reason = tie ? 'relationTie' : fact.role === '家长' ? 'parent' : 'relation';
            hits.set(i, { reason, priority: tie ? 0 : depth ? .8 : .9, depth, score: fact.score,
                proof: { visit, intent, profile: fact.profile, relation, initialized: fact.initialized,
                    source: fact.sources || index.rows[fact.source]?.key },
                words: [...visit, ...intent, ...fact.profile] });
        }
    }
}

// Named references may use two previous turns. Relations and arrivals use one.
export function recall(index, newestFirst, eligible, context = {}) {
    const current = newestFirst[0] || '';
    const cues = current ? relationCues(index, current, context, 0) : [];
    const hits = matchMessage(index, current, eligible, cues);
    if (current) matchRelations(index, newestFirst, eligible, hits, context, cues);
    const shared = new Set(), clues = new Set();
    for (const [i, hit] of hits) {
        if (hit.reason === 'shared') shared.add(i);
        if (hit.reason === 'partial') clues.add(i);
    }
    const hasAnswer = [...hits.values()].some(hit => hit.priority);
    const follow = current.length <= 48 && !FILLER.test(current) && !TOPIC_CHANGE.test(current)
        && (FOLLOW_UP.test(current) || (shared.size && /呢|哪|[?？]|怎么|[他她它]/.test(current)));
    if (!hasAnswer && follow) {
        for (let depth = 1; depth <= 2 && depth < newestFirst.length; depth++) {
            const earlier = newestFirst[depth];
            const turn = matchMessage(index, earlier, eligible, relationCues(index, earlier, context, depth));
            const named = [...turn].filter(([, h]) => h.priority >= PRIORITY.resolved);
            if (!named.length) {
                if (TOPIC_CHANGE.test(earlier) || [...turn.values()].some(h => h.priority || h.reason === 'shared')) break;
                continue;
            }
            const possible = named.filter(([i]) => (!shared.size || shared.has(i)) && (!clues.size || clues.has(i)));
            if (possible.length === 1) {
                const [i, previous] = possible[0];
                hits.set(i, { reason: 'follow', priority: PRIORITY.follow, score: 0, depth,
                    words: [...(hits.get(i)?.words || []), previous.words[0]] });
            } else if (possible.length > 1) {
                for (const [i, previous] of possible) {
                    hits.set(i, { reason: 'ambiguous', priority: 0, score: 0, depth, words: [previous.words[0]] });
                }
            }
            break;
        }
    }
    if (current) matchScene(index, newestFirst, eligible, hits);
    return new Map(Array.from(hits, ([i, hit]) => {
        const row = index.rows[i];
        // Never copy a free-form comment into the entry.
        const label = hit.proof?.relation && row.plainTitle && row.literalTitle && personName.test(row.title) ? row.title : row.label;
        if (label && !row.body.includes(label) && (['scene', 'relation', 'parent'].includes(hit.reason)
            || (['phrase', 'clues', 'resolved'].includes(hit.reason) && readDuty(row)))) hit.label = label;
        return [row.key, hit];
    }));
}
