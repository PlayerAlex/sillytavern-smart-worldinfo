// One in-memory search index per set of world books. No conversation or model state.
const STOP = new Set(('这个 那个 这些 那些 他们 她们 我们 你们 这里 那里 这样 那样 知道 看到 看着 ' +
    '什么 怎么 为什么 然后 还是 已经 现在 自己 一个 一下 一些 只是 没有 就是 如果 可以 时候 因为 ' +
    '所以 但是 还有 说着 说道 开始 继续 起来 过来 出去 进行 需要 可能 一直 非常 对方 角色 人物 介绍 ' +
    'the and are you she that this for with her his from was have').split(' '));
const DISCOURSE = /为什么|怎么(?:样)?|什么(?:时候)?|有没有|会不会|好不好|能不能|是不是|没有|已经|刚才|现在|今天|昨天|明天|这次|然后|于是|好像|似乎|([看想问说听试等瞧走笑])\1|[的了着吗呢吧啊呀哦嗯嘛啦]/g;
const FOLLOW_UP = /那件|那位|那次|那些|这件|这位|刚才|先前|后来呢|结果呢|接着呢|还记得|下落|[他她它](?:们)?(?:呢|的|还|现在|怎么|到底|在|说|有|是|会|去|要|能|想|[？?])|^(?:[他她它]|那人|此人)|\b(?:he|she|they|that one)\b/i;
const TOPIC_CHANGE = /换(?:个|一个)?话题|另一个问题|镜头(?:一)?转|切换场景|场景切换|转场到|说点别的/;
const FILLER = /^(?:嗯|好[的吧啊]?|哦|是[啊的]?|行|知道了|继续|笑了笑|ok(?:ay)?|yes|no|[\s\p{P}\p{S}])+$/iu;

// Strip hidden material before all lookups, including regexes and secondary keys.
// Keep the original punctuation for user-defined regular expressions.
export function visibleText(text) {
    return String(text ?? '')
        .replace(/<!--[\s\S]*?(?:-->|$)|<(think|thinking|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
        .replace(/<[^<>\n]{1,100}>|\{\{[^{}\n]+\}\}/g, ' ').replace(/^@@[^\n]*/gm, ' ').trim();
}

function* terms(text) {
    const clean = text.replace(DISCOURSE, word => ' '.repeat(word.length));
    for (const match of clean.matchAll(/[\u3400-\u9fff]+|[a-z0-9][a-z0-9_-]+/gi)) {
        const word = match[0];
        if (word.charCodeAt(0) < 0x3400) {
            if (!STOP.has(word.toLowerCase()) && !/^\d+$/.test(word)) yield [word, match.index];
            continue;
        }
        for (let i = 0; i < word.length - 1; i++) {
            for (let size = 2; size <= 3 && i + size <= word.length; size++) {
                const token = word.slice(i, i + size);
                if (!STOP.has(token)) yield [token, match.index + i];
            }
        }
    }
}

// BM25F, in document order. Each posting list stores pairs of row id and weight.
// A term appearing in several fields contributes once to the document frequency.
function buildPostings(rows) {
    const postings = new Map();
    const fields = [['names', 2.8, .35], ['description', 1.8, .5], ['body', 1, .65]].map(([key, weight, b]) => {
        const lengths = rows.map(row => row[key].length).filter(Boolean);
        const average = lengths.reduce((a, n) => a + n, 0) / (lengths.length || 1);
        return { key, weight, b, average };
    });
    for (const [i, row] of rows.entries()) {
        for (const { key, weight, b, average } of fields) {
            if (!row[key]) continue;
            const norm = weight / (1 - b + b * row[key].length / average);
            for (const [word] of terms(row[key])) {
                const term = row.sensitive && /[a-z]/i.test(word) ? `=${word}` : word.toLowerCase();
                const list = postings.get(term);
                if (!list) postings.set(term, [i, norm]);
                else if (list[list.length - 2] === i) list[list.length - 1] += norm;
                else list.push(i, norm);
            }
        }
    }
    const maxIdf = Math.log((rows.length + 1) / 1.5);
    for (const [term, list] of postings) {
        const df = list.length / 2;
        if (rows.length >= 6 && df > rows.length * .45) {
            postings.delete(term);
            continue;
        }
        const idf = Math.log((rows.length + 1) / (df + .5)) / maxIdf;
        for (let j = 1; j < list.length; j += 2) list[j] = idf * (2.2 * list[j]) / (1.2 + list[j]);
    }
    return postings;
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
    return { rows, buckets, patterns, postings: buildPostings(rows) };
}

// Match longest eligible name at each position. Mask it so the same text cannot
// also become independent body evidence for a different entry.
function scanNames(index, text, eligible, record) {
    const lower = text.toLowerCase();
    const rest = [];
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
        rest.push(text.slice(last, start));
        last = start + length;
        start = last - 1;
    }
    rest.push(text.slice(last));
    return rest.join(' ');
}

// A sequence of adjacent query hits is a phrase only if it occurs verbatim in
// the same field of the entry. Never glue unrelated words together for display.
function findPhrase(row, hits, text) {
    let best = '';
    for (let i = 0; i < hits.length; i++) {
        const first = hits[i];
        let distinctive = first.unique;
        for (let j = i + 1; j < hits.length; j++) {
            const last = hits[j];
            const end = last.at + last.word.length;
            if (end - first.at > 18) break;
            distinctive ||= last.unique;
            if (!distinctive || last.at < first.at + first.word.length || end - first.at <= best.length) continue;
            const phrase = text.slice(first.at, end);
            if (!/^[\u3400-\u9fff]+$/.test(phrase)) continue;
            if (row.description.includes(phrase) || row.body.includes(phrase) || row.names.includes(phrase)) best = phrase;
        }
    }
    return best;
}

// Weighted interval scheduling prevents overlapping n-grams from voting twice.
function independentClues(hits) {
    const best = [{ score: 0 }];
    for (const hit of hits) {
        let n = best.length - 1;
        while (n && hits[n - 1].at + hits[n - 1].word.length > hit.at) n--;
        const prev = best[n];
        const score = prev.score + hit.weight;
        const skip = best[best.length - 1];
        best.push(score > skip.score ? { score, hit, prev } : skip);
    }
    const clues = [];
    for (let node = best.at(-1); node.hit; node = node.prev) clues.push(node.hit);
    return clues.reverse();
}

function nearInEntry(row, a, b) {
    for (const field of [row.description, row.body, row.names]) {
        const source = row.sensitive ? field : field.toLowerCase();
        const left = row.sensitive ? a : a.toLowerCase();
        const right = row.sensitive ? b : b.toLowerCase();
        let i = source.indexOf(left), j = source.indexOf(right);
        while (i >= 0 && j >= 0) {
            if (Math.abs(i - j) <= 64 && (i + left.length <= j || j + right.length <= i)) return true;
            if (i < j) i = source.indexOf(left, i + 1);
            else j = source.indexOf(right, j + 1);
        }
    }
    return false;
}

function lexicalHits(index, text, eligible) {
    const candidates = new Map();
    const seen = new Set();
    for (const [word, at] of terms(text)) {
        const lookups = /[a-z]/i.test(word) ? [word.toLowerCase(), `=${word}`] : [word];
        for (const term of lookups) {
            const list = index.postings.get(term);
            if (!list || seen.has(term)) continue;
            seen.add(term);
            for (let j = 0; j < list.length; j += 2) {
                const i = list[j];
                if (eligible && !eligible.has(index.rows[i].key)) continue;
                if (!candidates.has(i)) candidates.set(i, []);
                candidates.get(i).push({ word, at, unique: list.length === 2, weight: list[j + 1] * (word.length >= 3 ? 1.45 : 1) });
            }
        }
    }
    const result = new Map();
    for (const [i, hits] of candidates) {
        const row = index.rows[i];
        const phrase = findPhrase(row, hits, text);
        const clues = independentClues(hits);
        const score = clues.reduce((sum, clue) => sum + clue.weight, 0);
        if (phrase) {
            result.set(i, { reason: 'phrase', words: [phrase], score });
            continue;
        }
        // Require a distinctive clue plus independent evidence in both texts.
        // A single rare word may resolve a shared name, but cannot trigger alone.
        const anchors = clues.filter(x => x.unique && x.word.length >= 3).sort((a, b) => b.weight - a.weight);
        if (!anchors.length) continue;
        const anchor = anchors[0];
        const other = clues.find(x => x !== anchor && Math.abs(x.at - anchor.at) <= 64
            && x.weight > 0 && nearInEntry(row, anchor.word, x.word));
        result.set(i, { reason: other ? 'clues' : 'partial', words: other ? [anchor.word, other.word] : [anchor.word], score });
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
    const rest = scanNames(index, text, eligible, record);
    for (const { i, regex } of index.patterns) {
        if (eligible && !eligible.has(index.rows[i].key)) continue;
        regex.lastIndex = 0;
        const match = regex.exec(visible);
        if (match) record(i, 'regex', [regex.toString(), match[0].slice(0, 48)].filter(Boolean));
    }
    if (FILLER.test(text)) return hits;
    const evidence = lexicalHits(index, rest, eligible);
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
