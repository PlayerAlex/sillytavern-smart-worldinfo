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
export function visibleText(text) {
    return String(text ?? '')
        .replace(/<!--[\s\S]*?(?:-->|$)|<(think|thinking|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
        .replace(/<[^<>\n]{1,100}>|\{\{[^{}\n]+\}\}/g, ' ').replace(/^@@[^\n]*/gm, ' ').trim();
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
        return { key: doc.key, sensitive: doc.sensitive, names: [...names.values()].join(' '),
            description: visibleText(doc.description).normalize('NFKC'), body: visibleText(doc.content).normalize('NFKC') };
    });
    for (const bucket of buckets.values()) bucket.sort((a, b) => b.name.length - a.name.length);
    return { rows, buckets, patterns, postings: null };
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

function matchMessage(index, visible, eligible) {
    const text = visible.normalize('NFKC');
    const hits = new Map();
    const record = (i, reason, words, score = 0) => {
        const prev = hits.get(i);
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

// Only the current message is a search query. Look back at most two messages
// to resolve a reference, and stop at the nearest explicit focus or scene cut.
export function recall(index, newestFirst, eligible) {
    const current = newestFirst[0] || '';
    const hits = matchMessage(index, current, eligible);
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
            const turn = matchMessage(index, earlier, eligible);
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
    return new Map(Array.from(hits, ([i, hit]) => [index.rows[i].key, hit]));
}
