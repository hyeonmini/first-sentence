import crypto from 'node:crypto';
import {
  inferConcepts,
  extractAuthorFromSource,
  inferLineage,
  getAntithesisConcepts
} from '../corpus/concept_graph.js';
import { recommendPlainContinuation } from '../corpus/plain_continuations.js';
import {
  weaveNextParagraph,
  verifyProviderKey,
  curatePassagesBatchWithAI
} from '../corpus/ai_weaver.js';

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://www.gstatic.com https://apis.google.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: https://lh3.googleusercontent.com https://*.googleusercontent.com",
    "connect-src 'self' https://*.googleapis.com https://*.firebaseio.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com",
    "frame-src 'self' https://*.firebaseapp.com https://accounts.google.com",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'"
  ].join('; ')
};

function jsonResponse(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

async function ensureResolvedVaultSecret(env) {
  if (env._resolvedVaultSecret) return env._resolvedVaultSecret;
  let secret = String(env.VAULT_SECRET || '').trim();
  if (!secret && env.DB) {
    secret = String(await getSetting(env.DB, 'vault_master_secret', '')).trim();
    if (!secret) {
      secret = crypto.randomBytes(32).toString('hex');
      await setSetting(env.DB, 'vault_master_secret', secret);
    }
  }
  env._resolvedVaultSecret = secret || crypto.randomBytes(32).toString('hex');
  return env._resolvedVaultSecret;
}

function getVaultKey(env) {
  const secret = String(env.VAULT_SECRET || env._resolvedVaultSecret || '').trim();
  return crypto.createHash('sha256').update(secret).digest();
}

function encryptSecret(env, plainText) {
  const clean = String(plainText || '').trim();
  if (!clean) return '';
  if (clean.startsWith('enc:v1:')) return clean;
  const key = getVaultKey(env);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecret(env, stored) {
  const raw = String(stored || '').trim();
  if (!raw) return '';
  if (!raw.startsWith('enc:v1:')) return raw;
  try {
    const [, , ivHex, tagHex, dataHex] = raw.split(':');
    const key = getVaultKey(env);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const dec = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
    return dec.toString('utf8');
  } catch (_) {
    return '';
  }
}

function hashPin(env, pin) {
  const clean = String(pin || '').trim();
  if (!clean) return '';
  if (clean.startsWith('pin:v1:')) return clean;
  const digest = crypto.createHmac('sha256', getVaultKey(env)).update(clean).digest('hex');
  return `pin:v1:${digest}`;
}

function verifyPinCode(env, savedPin, candidatePin) {
  const saved = String(savedPin || '').trim();
  if (!saved) return true;
  const cand = String(candidatePin || '');
  const expected = saved.startsWith('pin:v1:') ? saved : hashPin(env, saved);
  const actual = hashPin(env, cand);
  const bufA = Buffer.from(expected, 'utf8');
  const bufB = Buffer.from(actual, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getKstDateString(date = new Date()) {
  const kst = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 10);
}

function deriveAutoTitle(content) {
  const firstLine = String(content || '')
    .split(/\n+/)
    .map(l => l.trim())
    .find(Boolean) || '';
  if (!firstLine) return '';
  let body = firstLine.replace(/^[-#*>\s]+/, '');
  const quoteMatch = body.match(/^["“](.+?)["”]\s*(?:—|--|―)\s*.+$/);
  if (quoteMatch) {
    body = quoteMatch[1].trim();
  } else {
    body = body.replace(/^["“‘]+|["”’]+$/g, '').trim();
  }
  const firstSent = (body.split(/[.?!…]+/)[0] || body).trim();
  if (!firstSent) return '';
  if (firstSent.length <= 22) return firstSent.replace(/[,;:\s]+$/, '');
  const commaIdx = firstSent.indexOf(',');
  if (commaIdx >= 5 && commaIdx <= 20) return firstSent.slice(0, commaIdx).trim();
  const words = firstSent.split(/\s+/);
  let acc = '';
  for (const w of words) {
    const next = acc ? `${acc} ${w}` : w;
    if (next.length > 19) break;
    acc = next;
  }
  if (acc.length >= 5) return `${acc.replace(/[,;:\s]+$/, '')}…`;
  return `${firstSent.slice(0, 19).trim()}…`;
}

function countWordsAndChars(text) {
  const cleaned = (text || '').trim();
  if (!cleaned) return { wordCount: 0, charCount: 0 };
  const words = cleaned.split(/\s+/).filter(Boolean).length;
  return { wordCount: words, charCount: cleaned.length };
}

async function getSetting(db, key, fallback = '') {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row ? row.value : fallback;
}

async function setSetting(db, key, value) {
  await db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').bind(key, String(value)).run();
}

async function ensurePassagesSeeded(db) {
  const row = await db.prepare('SELECT COUNT(*) AS cnt FROM passages').first();
  return Number(row?.cnt || 0);
}

// ============================================================================
// In-memory sync adapter over loaded passages rows so corpus/recommender & ai_weaver work identically
// ============================================================================
function buildMemoryPassageDb(passageRows) {
  return {
    prepare(sql) {
      return {
        all() {
          return passageRows;
        },
        get(param) {
          if (sql.includes('WHERE id = ?')) {
            return passageRows.find(r => Number(r.id) === Number(param)) || null;
          }
          if (sql.includes('WHERE text LIKE ?')) {
            const prefix = String(param || '').replace(/%$/, '');
            return passageRows.find(r => String(r.text || '').startsWith(prefix)) || null;
          }
          return null;
        }
      };
    }
  };
}

// Full passage recommender using exact same logic as corpus/recommender.js
const STOPWORDS = new Set([
  '그리고', '그러나', '하지만', '그래서', '그런데', '그러면', '그러므로', '따라서',
  '나는', '내가', '나의', '우리', '우리가', '그것', '이것', '저것', '수', '것', '등',
  '있다', '없다', '하다', '되다', '이다', '같다', '보다', '위해', '대해', '통해',
  '생각', '마음', '사람', '때문', '정도', '지금', '오늘', '하루'
]);

function hydrateRow(row) {
  if (!row) return null;
  let concepts = [];
  try { concepts = JSON.parse(row.concepts_json || '[]'); } catch (_) {}
  return {
    id: row.id,
    text: row.text,
    author: row.author,
    source: row.source,
    cat: row.cat,
    lineage: row.lineage,
    concepts,
    tagsPattern: row.tags_pattern || ''
  };
}

function extractContextTokens(text = '') {
  if (!text || !text.trim()) return [];
  const rawWords = String(text)
    .replace(/["“”'‘’—―\-.,?!()[\]《》〈〉/]/g, ' ')
    .split(/\s+/)
    .map(w => w.trim())
    .filter(w => w.length >= 2);
  const tokens = new Set();
  for (const w of rawWords) {
    const stem = w.replace(/(은|는|이|가|을|를|에|에서|으로|로|과|와|도|만|의|에게|부터|까지|처럼|보다|하고|하며|하던|하는|했다|한다|였다|이다|네요|군요|어요|아요|습니다)$/, '');
    const candidate = stem.length >= 2 ? stem : w.slice(0, 3);
    if (candidate.length >= 2 && !STOPWORDS.has(candidate)) tokens.add(candidate);
  }
  return Array.from(tokens).slice(-14);
}

function countTokenOverlap(passage, tokens = []) {
  if (!tokens.length) return 0;
  let hits = 0;
  const hay = `${passage.text} ${passage.tagsPattern}`;
  for (const tok of tokens) if (hay.includes(tok)) hits += 1;
  return hits;
}

function concisenessScore(passage) {
  const len = (passage.text || '').length;
  if (len <= 75) return 1.1;
  if (len <= 105) return 0.5;
  if (len > 140) return -1.4;
  return 0;
}

function matchesEditorContext(passage, text) {
  if (!text || !passage.tagsPattern) return false;
  try { return new RegExp(passage.tagsPattern).test(text); } catch (_) { return false; }
}

function withWaGwa(word = '') {
  const trimmed = String(word).trim();
  if (!trimmed) return word;
  const code = trimmed.charCodeAt(trimmed.length - 1);
  if (code >= 0xAC00 && code <= 0xD7A3) {
    return `${trimmed}${(code - 0xAC00) % 28 !== 0 ? '과' : '와'}`;
  }
  return `${trimmed}와`;
}

function pickBest(pool, excludeSet, currentId, scorer) {
  if (!pool.length) return { chosen: null, resetSeen: false };
  let candidates = pool.filter(p => !excludeSet.has(p.id) && p.id !== currentId);
  let resetSeen = false;
  if (candidates.length === 0) {
    resetSeen = true;
    candidates = pool.filter(p => pool.length <= 1 || p.id !== currentId);
  }
  let best = candidates[0];
  let bestScore = -Infinity;
  for (const p of candidates) {
    const sc = scorer(p);
    if (sc > bestScore) { bestScore = sc; best = p; }
  }
  return { chosen: best, resetSeen };
}

function recommendPassageFromRows(rawRows, opts = {}) {
  const mode = opts.mode || 'fresh';
  const category = opts.category || '전체';
  const editorText = String(opts.editorText || '').trim();
  const paragraphs = editorText.split(/\n+/).map(s => s.trim()).filter(Boolean);
  const lastParagraph = paragraphs[paragraphs.length - 1] || '';
  const recentText = String(opts.recentText || lastParagraph || editorText).trim();
  const contextTokens = extractContextTokens(lastParagraph || recentText || editorText);
  const currentId = Number(opts.currentId || -1);
  const excludeSet = new Set(Array.isArray(opts.excludeIds) ? opts.excludeIds.map(Number) : []);
  const plainContinuation = recommendPlainContinuation({
    editorText,
    excludeTexts: opts.excludeContinuations || []
  });

  const allRows = rawRows.map(hydrateRow);
  const totalCount = allRows.length;
  if (totalCount === 0) {
    return { passage: null, anchor: null, relationLabel: '', totalCount: 0, resetSeen: false };
  }

  const currentPassage = allRows.find(p => p.id === currentId) || null;
  const userWritingParas = editorText.split(/\n+/).map(p => p.trim()).filter(p => p && !/^["“].+["”]\s*(?:—|--|―)\s*.+$/.test(p));
  const lastUserPara = userWritingParas[userWritingParas.length - 1] || '';
  const userAnchor = lastUserPara.length >= 4
    ? { id: -2, isUserText: true, text: lastUserPara, author: '내 문장', source: '내가 쓴 문장', cat: '전체', lineage: '현대 에세이·비평', concepts: inferConcepts(lastUserPara, editorText), tagsPattern: '' }
    : null;

  let prevAnchor = userAnchor;
  if (opts.anchor && opts.anchor.id && opts.anchor.id > 0) {
    const found = allRows.find(p => p.id === Number(opts.anchor.id));
    if (found) {
      prevAnchor = { ...found };
      if (userAnchor) prevAnchor.concepts = Array.from(new Set([...userAnchor.concepts, ...found.concepts])).slice(0, 3);
    }
  } else if (opts.anchor && opts.anchor.text) {
    const author = opts.anchor.author || extractAuthorFromSource(opts.anchor.source || '');
    const baseConcepts = Array.isArray(opts.anchor.concepts) && opts.anchor.concepts.length ? opts.anchor.concepts : inferConcepts(opts.anchor.text, opts.anchor.source || '');
    prevAnchor = {
      id: opts.anchor.id || -1,
      isUserText: Boolean(opts.anchor.isUserText),
      text: opts.anchor.text,
      author,
      source: opts.anchor.source || author,
      cat: opts.anchor.cat || '철학',
      lineage: opts.anchor.lineage || inferLineage(author, opts.anchor.cat || '철학'),
      concepts: userAnchor ? Array.from(new Set([...userAnchor.concepts, ...baseConcepts])).slice(0, 3) : baseConcepts,
      tagsPattern: ''
    };
  }
  const anchor = mode === 'fresh' && opts.clearAnchor ? null : prevAnchor;
  const notQuoted = allRows.filter(p => {
    if (anchor && p.id === anchor.id) return false;
    if (editorText && editorText.includes(p.text.slice(0, 18))) return false;
    return true;
  });
  const baseAll = notQuoted.length > 0 ? notQuoted : allRows;
  const filterByCat = list => {
    if (category === '전체') return list;
    const sub = list.filter(p => p.cat === category);
    return sub.length > 0 ? sub : list;
  };

  if (mode === 'same_concept' && anchor) {
    const targetConcepts = anchor.concepts.length ? anchor.concepts : inferConcepts(anchor.text, anchor.source);
    const hasTopicMatch = p => matchesEditorContext(p, lastParagraph || recentText) || countTokenOverlap(p, contextTokens) >= 1;
    let pool = filterByCat(baseAll.filter(p => p.concepts.some(c => targetConcepts.includes(c)) || hasTopicMatch(p)));
    if (!pool.length) pool = baseAll.filter(p => p.concepts.some(c => targetConcepts.includes(c)) || hasTopicMatch(p));
    if (!pool.length) pool = filterByCat(baseAll);
    const { chosen, resetSeen } = pickBest(pool, excludeSet, currentId, p => {
      let score = Math.random() * 1.1 + concisenessScore(p);
      score += p.concepts.filter(c => targetConcepts.includes(c)).length * 2.6;
      score += countTokenOverlap(p, contextTokens) * 3.0;
      if (p.author !== anchor.author) score += 1.2;
      if (p.cat !== anchor.cat) score += 0.5;
      if (matchesEditorContext(p, lastParagraph || recentText)) score += 4.5;
      else if (matchesEditorContext(p, editorText)) score += 2.2;
      return score;
    });
    const sharedConcept = chosen.concepts.find(c => targetConcepts.includes(c)) || targetConcepts[0];
    const relPrefix = anchor.isUserText ? '쓰신 문장과 같은 결' : `${withWaGwa(anchor.author)} 같은 결`;
    return { passage: chosen, anchor, mode: 'same_concept', relationLabel: `${relPrefix} · ${sharedConcept}`, plainContinuation, totalCount, resetSeen };
  }

  if (mode === 'contra_concept' && anchor) {
    const baseConcepts = anchor.concepts.length ? anchor.concepts : inferConcepts(anchor.text, anchor.source);
    const antiConcepts = getAntithesisConcepts(baseConcepts);
    const primaryAnti = antiConcepts[0];
    let pool = filterByCat(baseAll.filter(p => p.concepts.some(c => antiConcepts.includes(c))));
    if (!pool.length) pool = baseAll.filter(p => p.concepts.some(c => antiConcepts.includes(c)));
    if (!pool.length) pool = filterByCat(baseAll);
    const { chosen, resetSeen } = pickBest(pool, excludeSet, currentId, p => {
      let score = Math.random() * 1.2 + concisenessScore(p);
      if (primaryAnti && p.concepts.includes(primaryAnti)) score += 5.2;
      score += p.concepts.filter(c => antiConcepts.includes(c)).length * 2.2;
      score += countTokenOverlap(p, contextTokens) * 1.5;
      if (p.concepts.some(c => baseConcepts.includes(c))) score -= 3.5;
      if (p.author !== anchor.author) score += 1.2;
      if (matchesEditorContext(p, lastParagraph || recentText)) score += 1.8;
      return score;
    });
    const matchedAnti = (primaryAnti && chosen.concepts.includes(primaryAnti)) ? primaryAnti : (chosen.concepts.find(c => antiConcepts.includes(c)) || antiConcepts[0] || '다른 시선');
    const relPrefix = anchor.isUserText ? '쓰신 생각에 맞서는 반대 시선' : `${anchor.author}에 맞서는 반대 시선`;
    return { passage: chosen, anchor, mode: 'contra_concept', relationLabel: `${relPrefix} · ${matchedAnti}`, plainContinuation, totalCount, resetSeen };
  }

  if (mode === 'same_author' && anchor && !anchor.isUserText) {
    const authorPool = baseAll.filter(p => p.author === anchor.author);
    const unseenAuthor = authorPool.filter(p => !excludeSet.has(p.id) && p.id !== currentId);
    if (unseenAuthor.length > 0) {
      const { chosen } = pickBest(unseenAuthor, excludeSet, currentId, p => Math.random() * 1.2 + concisenessScore(p) + countTokenOverlap(p, contextTokens) * 2.0 + (matchesEditorContext(p, recentText) ? 2.0 : 0));
      return { passage: chosen, anchor, mode: 'same_author', relationLabel: `${anchor.author}의 다른 글귀`, plainContinuation, totalCount, resetSeen: false };
    }
    const lineagePool = baseAll.filter(p => p.lineage === anchor.lineage && p.author !== anchor.author);
    const effectivePool = [...authorPool, ...lineagePool].length > 0 ? [...authorPool, ...lineagePool] : filterByCat(baseAll);
    const { chosen, resetSeen } = pickBest(effectivePool, excludeSet, currentId, p => Math.random() * 1.2 + concisenessScore(p) + (p.author === anchor.author ? 1.0 : 0) + countTokenOverlap(p, contextTokens) * 2.0);
    const label = chosen.author === anchor.author ? `${anchor.author}의 다른 글귀` : `${withWaGwa(anchor.author)} 맞닿은 계보 · ${anchor.lineage}`;
    return { passage: chosen, anchor, mode: 'same_author', relationLabel: label, plainContinuation, totalCount, resetSeen };
  }

  const freshPool = filterByCat(baseAll);
  const inferredUserConcepts = editorText ? inferConcepts(lastParagraph || recentText, editorText) : [];
  const { chosen, resetSeen } = pickBest(freshPool, excludeSet, currentId, p => {
    let score = Math.random() * 1.25 + concisenessScore(p);
    if (editorText) {
      score += countTokenOverlap(p, contextTokens) * 3.0;
      if (matchesEditorContext(p, lastParagraph || recentText)) score += 4.5;
      else if (matchesEditorContext(p, editorText)) score += 2.2;
      if (p.concepts.some(c => inferredUserConcepts.includes(c))) score += 2.0;
    }
    if (currentPassage) {
      if (p.author === currentPassage.author) score -= 2.5;
      if (category === '전체' && p.cat !== currentPassage.cat) score += 0.85;
    }
    if (opts.clearAnchor && prevAnchor) {
      if (p.author === prevAnchor.author) score -= 3.0;
      if (p.concepts.some(c => prevAnchor.concepts.includes(c))) score -= 1.2;
    }
    return score;
  });

  const resolvedAnchor = opts.clearAnchor ? (userAnchor || null) : anchor;
  const matchedConcept = (editorText && chosen) ? (chosen.concepts.find(c => inferredUserConcepts.includes(c)) || chosen.concepts[0] || '') : '';
  return {
    passage: chosen,
    anchor: resolvedAnchor,
    mode: 'fresh',
    relationLabel: (editorText && matchedConcept) ? `쓰신 내용과 이어지는 글귀 · ${matchedConcept}` : '',
    plainContinuation,
    totalCount,
    resetSeen
  };
}

async function findPreviousEchoes(db, userId, excludeId) {
  const { results: rows } = await db.prepare(`
    SELECT id, created_date, content, crystals_json
    FROM writings
    WHERE user_id = ? AND id != ? AND char_count > 0
    ORDER BY created_date DESC, id DESC
    LIMIT 12
  `).bind(userId, excludeId || 0).all();

  if (!rows || !rows.length) return [];
  const echoes = [];
  const seen = new Set();
  const add = (date, text) => {
    const clean = (text || '').trim();
    if (clean.length < 8 || seen.has(clean)) return;
    seen.add(clean);
    echoes.push({ date, text: clean });
  };
  for (const row of rows) {
    try {
      const crystals = JSON.parse(row.crystals_json || '[]');
      for (const c of crystals.reverse()) add(row.created_date, c);
    } catch (_) {}
    const lines = (row.content || '').split(/\n+/).map(s => s.trim()).filter(Boolean);
    if (lines.length) add(row.created_date, lines[lines.length - 1]);
  }
  return echoes.slice(0, 6);
}

async function resolveUserFromRequest(request, env, { createIfMissing = false } = {}) {
  const db = env.DB;
  const token = String(request.headers.get('x-session-token') || '').trim();
  if (token) {
    const sess = await db.prepare('SELECT user_id FROM sessions WHERE token = ?').bind(token).first();
    if (sess) {
      const u = await db.prepare('SELECT * FROM users WHERE id = ?').bind(sess.user_id).first();
      if (u) return { user: u, token };
    }
  }
  if (!createIfMissing) {
    return {
      user: {
        id: 'ephemeral_guest', email: '', name: '게스트', picture: '', auth_type: 'guest',
        ai_provider: 'gemini', gemini_key: '', openai_key: '', claude_key: '', theme: 'dark', pin_code: ''
      },
      token: ''
    };
  }
  const now = new Date().toISOString();
  const guestId = `guest_${crypto.randomBytes(8).toString('hex')}`;
  const newToken = crypto.randomBytes(24).toString('hex');
  await db.batch([
    db.prepare(`
      INSERT INTO users (id, email, name, picture, auth_type, ai_provider, gemini_key, openai_key, claude_key, theme, pin_code, created_at, last_login_at)
      VALUES (?, '', '게스트', '', 'guest', 'gemini', ?, ?, ?, 'dark', '', ?, ?)
    `).bind(
      guestId,
      encryptSecret(env, env.GEMINI_API_KEY || ''),
      encryptSecret(env, env.OPENAI_API_KEY || ''),
      encryptSecret(env, env.ANTHROPIC_API_KEY || ''),
      now,
      now
    ),
    db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)').bind(newToken, guestId, now)
  ]);
  const u = await db.prepare('SELECT * FROM users WHERE id = ?').bind(guestId).first();
  return { user: u, token: newToken };
}

function getUserActiveAiCredentials(env, user) {
  const gKey = (decryptSecret(env, user.gemini_key) || env.GEMINI_API_KEY || '').trim();
  const oKey = (decryptSecret(env, user.openai_key) || env.OPENAI_API_KEY || '').trim();
  const cKey = (decryptSecret(env, user.claude_key) || env.ANTHROPIC_API_KEY || '').trim();
  const hasKeys = { gemini: Boolean(gKey), openai: Boolean(oKey), claude: Boolean(cKey) };
  let activeProvider = user.ai_provider || 'gemini';
  if (!hasKeys[activeProvider]) {
    if (hasKeys.gemini) activeProvider = 'gemini';
    else if (hasKeys.openai) activeProvider = 'openai';
    else if (hasKeys.claude) activeProvider = 'claude';
  }
  const activeKey = activeProvider === 'openai' ? oKey : activeProvider === 'claude' ? cKey : gKey;
  return { aiProvider: activeProvider, hasAiKey: Boolean(activeKey), hasKeys, activeKey };
}

function getUserAiStatus(env, user) {
  const { aiProvider, hasAiKey, hasKeys } = getUserActiveAiCredentials(env, user);
  return { aiProvider, hasAiKey, hasKeys };
}

function isPinAuthorized(request, env, user) {
  const savedPin = (user.pin_code || '').trim();
  if (!savedPin) return true;
  let clientPin = '';
  try { clientPin = decodeURIComponent(request.headers.get('x-pin') || ''); } catch (_) { clientPin = request.headers.get('x-pin') || ''; }
  return verifyPinCode(env, savedPin, clientPin);
}

async function getFirebaseConfigs(env) {
  const configs = [];
  const primaryKey = String(env.FIREBASE_API_KEY || await getSetting(env.DB, 'firebase_api_key', '')).trim();
  const primaryDomain = String(env.FIREBASE_AUTH_DOMAIN || 'first-sentence-kr.firebaseapp.com').trim();
  const primaryProj = String(env.FIREBASE_PROJECT_ID || 'first-sentence-kr').trim();
  if (primaryKey) configs.push({ apiKey: primaryKey, authDomain: primaryDomain, projectId: primaryProj });

  const fbKey = String(env.FIREBASE_FALLBACK_API_KEY || await getSetting(env.DB, 'firebase_fallback_api_key', '')).trim();
  const fbDomain = String(env.FIREBASE_FALLBACK_AUTH_DOMAIN || 'sumshare-2025.firebaseapp.com').trim();
  const fbProj = String(env.FIREBASE_FALLBACK_PROJECT_ID || 'sumshare-2025').trim();
  if (fbKey) configs.push({ apiKey: fbKey, authDomain: fbDomain, projectId: fbProj });
  return configs;
}

async function verifyGoogleCredential(env, credential) {
  const apiKeys = (await getFirebaseConfigs(env)).map(c => c.apiKey).filter(Boolean);
  for (const apiKey of apiKeys) {
    try {
      const fbRes = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken: credential }) }
      );
      if (fbRes.ok) {
        const fbData = await fbRes.json();
        const u = Array.isArray(fbData.users) ? fbData.users[0] : null;
        if (u && (u.email || u.localId)) {
          return {
            sub: u.localId,
            email: (u.email || '').toLowerCase(),
            name: u.displayName || (u.email ? u.email.split('@')[0] : '사용자'),
            picture: u.photoUrl || ''
          };
        }
      }
    } catch (_) {}
  }
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
  if (!res.ok) throw new Error('Google 토큰 검증에 실패했습니다.');
  const payload = await res.json();
  const configuredClientId = String(await getSetting(env.DB, 'google_client_id', '') || env.GOOGLE_CLIENT_ID || '').trim();
  if (configuredClientId && payload.aud !== configuredClientId) {
    throw new Error('Google Client ID가 일치하지 않습니다.');
  }
  return {
    sub: payload.sub,
    email: (payload.email || '').toLowerCase(),
    name: payload.name || (payload.email ? payload.email.split('@')[0] : '사용자'),
    picture: payload.picture || ''
  };
}

async function parseJsonBody(request) {
  const raw = await request.text();
  if (!raw) return {};
  return JSON.parse(raw);
}

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      const pathname = url.pathname;
      const method = request.method;

      if (!pathname.startsWith('/api/')) {
        if (env.ASSETS) {
          const assetRes = await env.ASSETS.fetch(request);
          const headers = new Headers(assetRes.headers);
          for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
          if (pathname === '/' || pathname.endsWith('.html') || pathname.endsWith('.js') || pathname.endsWith('.css')) {
            headers.set('Cache-Control', 'no-cache');
          }
          return new Response(assetRes.body, { status: assetRes.status, statusText: assetRes.statusText, headers });
        }
        return new Response('Not Found', { status: 404, headers: SECURITY_HEADERS });
      }

      const db = env.DB;
      await ensureResolvedVaultSecret(env);
      const { user, token: resolvedToken } = await resolveUserFromRequest(request, env, { createIfMissing: true });

      if (pathname === '/api/status' && method === 'GET') {
        const savedPin = (user.pin_code || '').trim();
        return jsonResponse(200, {
          locked: Boolean(savedPin),
          authorized: isPinAuthorized(request, env, user),
          theme: user.theme || 'dark',
          sessionToken: resolvedToken || undefined
        });
      }

      if (pathname === '/api/unlock' && method === 'POST') {
        const body = await parseJsonBody(request);
        const savedPin = (user.pin_code || '').trim();
        if (verifyPinCode(env, savedPin, body.pin)) return jsonResponse(200, { ok: true });
        return jsonResponse(401, { error: '비밀번호가 일치하지 않습니다.' });
      }

      if (pathname === '/api/auth/google' && method === 'POST') {
        const body = await parseJsonBody(request);
        let profile = null;
        if (body.credential) {
          profile = await verifyGoogleCredential(env, body.credential);
        } else if (body.email) {
          const cleanEmail = String(body.email).trim().toLowerCase();
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
            return jsonResponse(400, { error: '유효한 이메일 주소를 입력해 주세요.' });
          }
          profile = { sub: cleanEmail, email: cleanEmail, name: String(body.name || cleanEmail.split('@')[0]).trim(), picture: '' };
        } else {
          return jsonResponse(400, { error: '로그인 정보가 없습니다.' });
        }

        const googleUserId = `google_${profile.email || profile.sub}`;
        const now = new Date().toISOString();
        const existing = await db.prepare("SELECT * FROM users WHERE id = ? OR (email != '' AND email = ?)").bind(googleUserId, profile.email).first();

        const isIsolatedGuest = user.auth_type === 'guest' && user.id !== 'default' && user.id !== 'ephemeral_guest';
        const guestGemini = isIsolatedGuest ? user.gemini_key : '';
        const guestOpenai = isIsolatedGuest ? user.openai_key : '';
        const guestClaude = isIsolatedGuest ? user.claude_key : '';
        const finalUserId = existing ? existing.id : googleUserId;

        if (!existing) {
          await db.prepare(`
            INSERT INTO users (id, email, name, picture, auth_type, ai_provider, gemini_key, openai_key, claude_key, theme, pin_code, created_at, last_login_at)
            VALUES (?, ?, ?, ?, 'google', ?, ?, ?, ?, ?, '', ?, ?)
          `).bind(
            finalUserId, profile.email, profile.name, profile.picture,
            user.ai_provider || 'gemini',
            guestGemini || encryptSecret(env, env.GEMINI_API_KEY || ''),
            guestOpenai || encryptSecret(env, env.OPENAI_API_KEY || ''),
            guestClaude || encryptSecret(env, env.ANTHROPIC_API_KEY || ''),
            user.theme || 'dark', now, now
          ).run();
        } else {
          await db.prepare(`
            UPDATE users
            SET name = ?, picture = COALESCE(NULLIF(?, ''), picture), last_login_at = ?,
                gemini_key = CASE WHEN gemini_key = '' THEN ? ELSE gemini_key END,
                openai_key = CASE WHEN openai_key = '' THEN ? ELSE openai_key END,
                claude_key = CASE WHEN claude_key = '' THEN ? ELSE claude_key END
            WHERE id = ?
          `).bind(profile.name || existing.name, profile.picture || '', now, guestGemini || '', guestOpenai || '', guestClaude || '', finalUserId).run();
        }

        if (isIsolatedGuest && user.id !== finalUserId) {
          await db.prepare('UPDATE writings SET user_id = ? WHERE user_id = ? AND char_count > 0').bind(finalUserId, user.id).run();
        }

        const newToken = crypto.randomBytes(24).toString('hex');
        await db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)').bind(newToken, finalUserId, now).run();
        const updatedUser = await db.prepare('SELECT * FROM users WHERE id = ?').bind(finalUserId).first();
        return jsonResponse(200, {
          ok: true,
          sessionToken: newToken,
          user: {
            id: updatedUser.id, email: updatedUser.email, name: updatedUser.name,
            picture: updatedUser.picture, authType: updatedUser.auth_type
          }
        });
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        const token = String(request.headers.get('x-session-token') || '').trim();
        if (token) await db.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
        const now = new Date().toISOString();
        const guestId = `guest_${crypto.randomBytes(8).toString('hex')}`;
        const newToken = crypto.randomBytes(24).toString('hex');
        await db.batch([
          db.prepare(`
            INSERT INTO users (id, email, name, picture, auth_type, ai_provider, gemini_key, openai_key, claude_key, theme, pin_code, created_at, last_login_at)
            VALUES (?, '', '게스트', '', 'guest', 'gemini', '', '', '', 'dark', '', ?, ?)
          `).bind(guestId, now, now),
          db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)').bind(newToken, guestId, now)
        ]);
        return jsonResponse(200, { ok: true, sessionToken: newToken });
      }

      if (!isPinAuthorized(request, env, user)) {
        return jsonResponse(401, { error: 'Locked' });
      }

      if (pathname === '/api/bootstrap' && method === 'GET') {
        const passageCount = await ensurePassagesSeeded(db, false);
        const { results: rawRows } = await db.prepare(`
          SELECT id, title, custom_title, content, crystals_json, char_count, created_date, updated_at
          FROM writings
          WHERE user_id = ?
          ORDER BY created_date DESC, id DESC
        `).bind(user.id).all();

        const writings = (rawRows || []).map(w => {
          const customTitle = String(w.custom_title || '').trim();
          return {
            id: w.id,
            title: customTitle || deriveAutoTitle(w.content || ''),
            custom_title: customTitle,
            content: w.content || '',
            crystals: (() => { try { return JSON.parse(w.crystals_json || '[]'); } catch (_) { return []; } })(),
            char_count: w.char_count,
            created_date: w.created_date
          };
        });

        const today = getKstDateString();
        const todayEntry = writings.find(w => w.created_date === today);
        const echoes = await findPreviousEchoes(db, user.id, todayEntry ? todayEntry.id : 0);
        const aiStatus = getUserAiStatus(env, user);
        const lastUpdated = await getSetting(db, 'last_passage_update_at', '');
        const googleClientId = String(await getSetting(db, 'google_client_id', '') || env.GOOGLE_CLIENT_ID || '').trim();

        return jsonResponse(200, {
          writings,
          echoes,
          user: { id: user.id, email: user.email, name: user.name, picture: user.picture, authType: user.auth_type },
          sessionToken: resolvedToken || undefined,
          googleClientId,
          firebaseConfigs: await getFirebaseConfigs(env),
          hasPin: Boolean((user.pin_code || '').trim()),
          aiProvider: aiStatus.aiProvider,
          hasAiKey: aiStatus.hasAiKey,
          hasKeys: aiStatus.hasKeys,
          passageCount,
          lastPassageUpdateAt: lastUpdated,
          theme: user.theme || 'dark',
          today
        });
      }

      if (pathname === '/api/echo' && method === 'GET') {
        const excludeId = Number(url.searchParams.get('exclude') || 0);
        return jsonResponse(200, { echoes: await findPreviousEchoes(db, user.id, excludeId) });
      }

      if (pathname === '/api/writings' && method === 'POST') {
        const body = await parseJsonBody(request);
        const now = new Date().toISOString();
        const createdDate = body.created_date || getKstDateString();
        const content = String(body.content || '');
        const customTitle = String(body.custom_title || '').trim().slice(0, 60);
        const crystals = Array.isArray(body.crystals) ? body.crystals : [];
        const title = customTitle || deriveAutoTitle(content);
        const { wordCount, charCount } = countWordsAndChars(content);

        const info = await db.prepare(`
          INSERT INTO writings (user_id, title, custom_title, content, crystals_json, word_count, char_count, created_date, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(user.id, title, customTitle, content, JSON.stringify(crystals), wordCount, charCount, createdDate, now, now).run();

        const id = Number(info.meta?.last_row_id || 0);
        const writing = { id, title, custom_title: customTitle, content, crystals, char_count: charCount, created_date: createdDate };
        return jsonResponse(201, { writing, echoes: await findPreviousEchoes(db, user.id, id) });
      }

      if (pathname.startsWith('/api/writings/') && method === 'PUT') {
        const id = Number(pathname.split('/').pop());
        const existing = await db.prepare('SELECT * FROM writings WHERE id = ? AND user_id = ?').bind(id, user.id).first();
        if (!existing) return jsonResponse(404, { error: 'Not found' });
        const body = await parseJsonBody(request);
        const content = body.content !== undefined ? String(body.content) : existing.content;
        const customTitle = body.custom_title !== undefined
          ? String(body.custom_title || '').trim().slice(0, 60)
          : String(existing.custom_title || '').trim();
        let crystals = [];
        try { crystals = JSON.parse(existing.crystals_json || '[]'); } catch (_) {}
        if (Array.isArray(body.crystals)) crystals = body.crystals;
        const title = customTitle || deriveAutoTitle(content);
        const { wordCount, charCount } = countWordsAndChars(content);
        const now = new Date().toISOString();

        await db.prepare(`
          UPDATE writings
          SET title = ?, custom_title = ?, content = ?, crystals_json = ?, word_count = ?, char_count = ?, updated_at = ?
          WHERE id = ? AND user_id = ?
        `).bind(title, customTitle, content, JSON.stringify(crystals), wordCount, charCount, now, id, user.id).run();

        return jsonResponse(200, {
          writing: { id, title, custom_title: customTitle, content, crystals, char_count: charCount, created_date: existing.created_date }
        });
      }

      if (pathname.startsWith('/api/writings/') && method === 'DELETE') {
        const id = Number(pathname.split('/').pop());
        await db.prepare('DELETE FROM writings WHERE id = ? AND user_id = ?').bind(id, user.id).run();
        return jsonResponse(200, { ok: true });
      }

      if (pathname === '/api/settings' && method === 'PUT') {
        const body = await parseJsonBody(request);
        if (body.theme !== undefined) {
          await db.prepare('UPDATE users SET theme = ? WHERE id = ?').bind(String(body.theme), user.id).run();
        }
        if (body.pin_code !== undefined) {
          await db.prepare('UPDATE users SET pin_code = ? WHERE id = ?').bind(hashPin(env, body.pin_code), user.id).run();
        }
        if (body.google_client_id !== undefined) {
          await setSetting(db, 'google_client_id', String(body.google_client_id).trim());
        }
        const updated = await db.prepare('SELECT pin_code FROM users WHERE id = ?').bind(user.id).first();
        return jsonResponse(200, { ok: true, hasPin: Boolean((updated?.pin_code || '').trim()) });
      }

      if (pathname === '/api/passages/next' && method === 'POST') {
        await ensurePassagesSeeded(db, false);
        const body = await parseJsonBody(request);
        const { results: rows } = await db.prepare('SELECT * FROM passages').all();
        const result = recommendPassageFromRows(rows || [], body || {});
        return jsonResponse(200, result);
      }

      if (pathname === '/api/continuations/next' && method === 'POST') {
        const body = await parseJsonBody(request);
        const cont = recommendPlainContinuation({
          editorText: body?.editorText || '',
          excludeTexts: body?.excludeTexts || []
        });
        return jsonResponse(200, cont);
      }

      if (pathname === '/api/admin/seed-passages' && method === 'POST') {
        const expected = String(env.MIGRATE_TOKEN || '').trim();
        const provided = String(request.headers.get('x-migrate-token') || '').trim();
        if (!expected || provided.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) {
          return jsonResponse(401, { error: 'Unauthorized' });
        }
        const body = await parseJsonBody(request);
        const list = Array.isArray(body.passages) ? body.passages : [];
        let inserted = 0;
        const CHUNK = 35;
        for (let i = 0; i < list.length; i += CHUNK) {
          const stmts = list.slice(i, i + CHUNK).map(r =>
            db.prepare(
              `INSERT INTO passages (text, author, source, cat, lineage, concepts_json, tags_pattern)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(text) DO UPDATE SET
                 author = excluded.author,
                 source = excluded.source,
                 cat = excluded.cat,
                 lineage = excluded.lineage,
                 concepts_json = excluded.concepts_json,
                 tags_pattern = excluded.tags_pattern`
            ).bind(
              String(r.text || ''),
              String(r.author || ''),
              String(r.source || ''),
              String(r.cat || '철학'),
              String(r.lineage || ''),
              String(r.concepts_json || '[]'),
              String(r.tags_pattern || '')
            )
          );
          await db.batch(stmts);
          inserted += stmts.length;
        }
        const cntRow = await db.prepare('SELECT COUNT(*) AS cnt FROM passages').first();
        return jsonResponse(200, { ok: true, processed: inserted, totalCount: Number(cntRow?.cnt || 0) });
      }

      if (pathname === '/api/passages/reload' && method === 'POST') {
        const cnt = await ensurePassagesSeeded(db, true);
        return jsonResponse(200, { ok: true, totalCount: cnt });
      }

      if (pathname === '/api/passages/update-now' && method === 'POST') {
        await ensurePassagesSeeded(db, false);
        const aiCreds = getUserActiveAiCredentials(env, user);
        let added = 0;
        if (aiCreds.hasAiKey) {
          const { results: existingRows } = await db.prepare('SELECT author FROM passages ORDER BY id DESC LIMIT 30').all();
          const batch = await curatePassagesBatchWithAI({
            provider: aiCreds.aiProvider,
            apiKey: aiCreds.activeKey,
            existingAuthors: (existingRows || []).map(r => r.author)
          });
          for (const raw of batch) {
            const text = String(raw.text || '').replace(/^["“”]+|["“”]+$/g, '').trim();
            if (text.length < 6) continue;
            const source = String(raw.source || raw.author || '작자 미상').trim();
            const cat = ['철학', '경전', '문학'].includes(raw.cat) ? raw.cat : '문학';
            const author = String(raw.author || extractAuthorFromSource(source)).trim();
            const lineage = inferLineage(author, cat);
            const tagsPattern = String(raw.tags || '');
            const concepts = inferConcepts(text, `${source} ${tagsPattern}`);
            const r = await db.prepare(
              `INSERT OR IGNORE INTO passages (text, author, source, cat, lineage, concepts_json, tags_pattern)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            ).bind(text, author, source, cat, lineage, JSON.stringify(concepts), tagsPattern).run();
            if (r.meta?.changes > 0) added += 1;
          }
        }
        const nowIso = new Date().toISOString();
        await setSetting(db, 'last_passage_update_at', nowIso);
        const cntRow = await db.prepare('SELECT COUNT(*) AS cnt FROM passages').first();
        return jsonResponse(200, { ok: true, added, totalCount: Number(cntRow?.cnt || 0), updatedAt: nowIso });
      }

      if ((pathname === '/api/ai/config' || pathname === '/api/ai/key') && method === 'POST') {
        const body = await parseJsonBody(request);
        const provider = ['gemini', 'openai', 'claude'].includes(body.provider) ? body.provider : (user.ai_provider || 'gemini');
        const col = provider === 'openai' ? 'openai_key' : provider === 'claude' ? 'claude_key' : 'gemini_key';

        if (body.selectOnly) {
          await db.prepare('UPDATE users SET ai_provider = ? WHERE id = ?').bind(provider, user.id).run();
          const refreshed = await db.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
          return jsonResponse(200, { ok: true, ...getUserAiStatus(env, refreshed) });
        }

        const nextKey = String(body.apiKey || '').trim();
        if (!nextKey) {
          await db.prepare(`UPDATE users SET ${col} = '' WHERE id = ?`).bind(user.id).run();
          const refreshed = await db.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
          return jsonResponse(200, { ok: true, ...getUserAiStatus(env, refreshed) });
        }

        try {
          const model = await verifyProviderKey(provider, nextKey);
          await db.prepare(`UPDATE users SET ai_provider = ?, ${col} = ? WHERE id = ?`)
            .bind(provider, encryptSecret(env, nextKey), user.id).run();
          const refreshed = await db.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
          return jsonResponse(200, { ok: true, model, ...getUserAiStatus(env, refreshed) });
        } catch (_) {
          const label = provider === 'openai' ? 'OpenAI' : provider === 'claude' ? 'Claude' : 'Gemini';
          return jsonResponse(400, { error: `유효하지 않은 ${label} API 키입니다. 키를 다시 확인해 주세요.` });
        }
      }

      if (pathname === '/api/weave' && method === 'POST') {
        const aiCreds = getUserActiveAiCredentials(env, user);
        if (!aiCreds.hasAiKey) {
          return jsonResponse(400, { code: 'NO_API_KEY', error: 'AI API 키가 설정되지 않았습니다.' });
        }
        const body = await parseJsonBody(request);
        const { results: passageRows } = await db.prepare('SELECT id, author, source, text, cat, tags_pattern FROM passages').all();
        const memDb = buildMemoryPassageDb(passageRows || []);
        try {
          const woven = await weaveNextParagraph({
            db: memDb,
            provider: aiCreds.aiProvider,
            apiKey: aiCreds.activeKey,
            direction: body.direction || 'reson',
            editorText: body.editorText || '',
            avoidAuthors: Array.isArray(body.avoidAuthors) ? body.avoidAuthors : [],
            styleOptions: body.styleOptions || {},
            currentDraft: body.currentDraft || null
          });
          return jsonResponse(200, woven);
        } catch (err) {
          if (err.message === 'INVALID_API_KEY') {
            return jsonResponse(400, { code: 'INVALID_API_KEY', error: '설정된 API 키가 유효하지 않습니다.' });
          }
          return jsonResponse(502, { error: err.message || 'AI 직조 중 오류가 발생했습니다.' });
        }
      }

      return jsonResponse(404, { error: 'Not Found' });
    } catch (err) {
      console.error('[first-sentence-worker]', err);
      return jsonResponse(500, { error: '요청을 처리하는 중 서버 오류가 발생했습니다.' });
    }
  }
};
