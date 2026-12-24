import { requireSession, body, guard, methodNotAllowed, ValidationError } from '../lib/http.js';
import { sql } from '../lib/db.js';
import { getSettings, findPhoto, removePhoto } from '../lib/store.js';
import { deletePhotos } from '../lib/blob.js';
import { notifyAll } from '../lib/push.js';
import { questionFor } from '../lib/questions.js';
import { searchPlaces } from '../lib/search.js';

/**
 * "우리" 탭 (10/27) — 버킷리스트·가계부·맛집·문화·일기·장소, 오늘의 질문, 콕 찌르기, 위치 공유를 함수 하나로.
 * (Vercel 무료 플랜은 함수 12개까지 — test.mjs 가 센다. 그래서 종류마다 파일을 만들지 않습니다.)
 *
 *   GET                         → { items, question, history, location, nudgesLeft }
 *   POST   { action: 'item', kind, title, memo, done, amount, day, lat, lng, photoId, rating }
 *   PATCH  { action: 'item', id, ...바꿀 칸 }
 *   DELETE ?id=                 → 그 항목
 *   POST   { action: 'answer', text }          오늘 질문에 답 — 둘 다 답해야 상대 답이 보입니다
 *   POST   { action: 'nudge' }                 상대 폰에 "콕" — 24시간에 3번까지
 *   POST   { action: 'location', on, lat, lng } 위치 공유 — 둘 다 켜야 서로 보이고, 끄면 지웁니다
 *
 * 모든 쿼리는 couple_id 로 거릅니다 (test.mjs 두 커플 구간이 새는지 봅니다).
 */
const KINDS = ['bucket', 'ledger', 'food', 'culture', 'diary', 'place'];
const NUDGE_LIMIT = 3;
const other = (slot) => (slot === 'a' ? 'b' : 'a');

/** 그 커플 시간대의 오늘 'YYYY-MM-DD' */
function today(timezone) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone || 'UTC' }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function cleanItem(input, partial = false) {
  const out = {};
  if (!partial || 'kind' in input) {
    if (!KINDS.includes(input.kind)) throw new ValidationError('error.badKind');
    out.kind = input.kind;
  }
  const text = (k, max) => { if (k in input) out[k] = String(input[k] ?? '').trim().slice(0, max); };
  text('title', 120);
  text('memo', 2000);
  if ('done' in input) out.done = !!input.done;
  if ('amount' in input) out.amount = input.amount === null || input.amount === '' ? null : Math.round(Number(input.amount)) || 0;
  if ('day' in input) {
    if (input.day && !/^\d{4}-\d{2}-\d{2}$/.test(input.day)) throw new ValidationError('error.badDate');
    out.day = input.day || null;
  }
  for (const k of ['lat', 'lng']) {
    if (!(k in input)) continue;
    const v = input[k] === null || input[k] === '' ? null : Number(input[k]);
    if (v !== null && (!Number.isFinite(v) || Math.abs(v) > (k === 'lat' ? 90 : 180))) throw new ValidationError('error.badPlace');
    out[k] = v;
  }
  if ('photoId' in input) out.photoId = input.photoId || null;
  if ('rating' in input) {
    // 맛집·문화 별점 1~5. 비우면 null
    const v = input.rating === null || input.rating === '' ? null : Math.round(Number(input.rating));
    if (v !== null && !(v >= 1 && v <= 5)) throw new ValidationError('error.badRating');
    out.rating = v;
  }
  if (!partial && !out.title && out.kind !== 'diary') throw new ValidationError('error.titleRequired');
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 항목에 붙이는 사진은 이 달력에 올린 것이어야 합니다 */
async function checkPhoto(coupleId, id) {
  if (!id) return;
  if (!UUID.test(String(id)) || !(await findPhoto(coupleId, id))) throw new ValidationError('error.noSuchPhoto');
}

/** 다른 것으로 바꿔 단 옛 사진은 치웁니다 — 남겨 두면 안 보이는 채로 일기 사진 한도를 먹어요 */
async function dropReplaced(coupleId, id) {
  const used = await sql`select 1 from items where couple_id = ${coupleId} and photo_id = ${id}`;
  if (used.length) return;
  const blobPath = await removePhoto(coupleId, id);
  if (blobPath) await deletePhotos([blobPath]).catch((e) => console.error('could not delete the photo file', e.message));
}

async function listItems(coupleId) {
  return sql`
    select id, kind, title, memo, done, amount, to_char(day, 'YYYY-MM-DD') as day, lat, lng,
           photo_id as "photoId", rating, member, created_at as "createdAt"
    from items where couple_id = ${coupleId}
    order by day desc nulls last, created_at desc`;
}

async function question(coupleId, slot, day, locale) {
  const rows = await sql`select member, text from answers where couple_id = ${coupleId} and qday = ${day}`;
  const mine = rows.find((r) => r.member === slot)?.text ?? null;
  const theirs = rows.find((r) => r.member === other(slot))?.text ?? null;
  // 내가 답하기 전엔 상대 답을 내려보내지 않습니다 — 화면에서 가리는 게 아니라 아예 안 보냅니다
  return { day, text: questionFor(day, locale), mine, theirs: mine === null ? null : theirs, theyAnswered: theirs !== null };
}

/** 지난 질문 (최근 60일). 내가 답한 날만 — 내가 안 한 날의 상대 답은 오늘 질문처럼 보내지 않습니다 */
async function history(coupleId, slot, day, locale) {
  const rows = await sql`
    select to_char(qday, 'YYYY-MM-DD') as day, member, text from answers
    where couple_id = ${coupleId} and qday < ${day}::date and qday >= ${day}::date - 60
    order by qday desc`;
  const days = [...new Set(rows.map((r) => r.day))];
  return days.map((d) => {
    const mine = rows.find((r) => r.day === d && r.member === slot)?.text ?? null;
    const theirs = rows.find((r) => r.day === d && r.member === other(slot))?.text ?? null;
    return { day: d, text: questionFor(d, locale), mine, theirs: mine === null ? null : theirs };
  }).filter((h) => h.mine !== null).slice(0, 30);
}

async function location(coupleId, slot) {
  const rows = await sql`select member, lat, lng, at from locations where couple_id = ${coupleId}`;
  const me = rows.find((r) => r.member === slot) || null;
  const them = rows.find((r) => r.member === other(slot)) || null;
  // 둘 다 켰을 때만 상대 위치를 보냅니다
  return { on: !!me, me, them: me && them ? them : null, theyOn: !!them };
}

async function nudgesLeft(coupleId, slot) {
  const [{ n }] = await sql`select count(*)::int as n from nudges where couple_id = ${coupleId} and member = ${slot} and at > now() - interval '24 hours'`;
  return Math.max(0, NUDGE_LIMIT - n);
}

export default guard(async (req, res) => {
  const session = await requireSession(req, res);
  if (!session) return;
  const { coupleId, slot } = session;
  const settings = await getSettings(coupleId);
  const day = today(settings.timezone);
  // 질문 글은 이 화면의 언어로 (?lang=) — 설정의 언어는 저장이 늦게 닿을 수 있고, 같은 커플도 기기마다 언어가 다를 수 있어서
  const asked = req.query?.lang || new URL(req.url, 'http://x').searchParams.get('lang');
  const lang = /^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(asked || '') ? asked : settings.locale;
  // 한꺼번에 묻습니다 — 하나씩 기다리면 저장 한 번에 DB 왕복 다섯 번입니다
  const state = async () => {
    const [items, q, past, where, left] = await Promise.all([
      listItems(coupleId), question(coupleId, slot, day, lang), history(coupleId, slot, day, lang),
      location(coupleId, slot), nudgesLeft(coupleId, slot),
    ]);
    return { items, question: q, history: past, location: where, nudgesLeft: left };
  };

  if (req.method === 'GET' && req.query?.search !== undefined) {
    // 지도 검색 — 검색어와 지도 중심만 바깥으로 나갑니다 (lib/search.js)
    const q = String(req.query.search).trim().slice(0, 80);
    const [lat, lng] = String(req.query.near || '').split(',').map(Number);
    const near = Number.isFinite(lat) && Number.isFinite(lng) && req.query.near ? { lat, lng } : null;
    if (!q) return res.status(200).json({ places: [] });
    try {
      return res.status(200).json({ places: await searchPlaces(q, near) });
    } catch (e) {
      console.error('map search', e.message);
      return res.status(502).json({ error: 'error.searchFailed' });
    }
  }
  if (req.method === 'GET') return res.status(200).json(await state());

  if (req.method === 'DELETE') {
    const id = req.query?.id || new URL(req.url, 'http://x').searchParams.get('id');
    const gone = await sql`delete from items where couple_id = ${coupleId} and id = ${id} returning photo_id as "photoId"`;
    // 일기에 붙은 사진도 같이 — 남겨 두면 어디서도 안 보이는 사진이 한도만 먹습니다
    const photoId = gone[0]?.photoId;
    const blobPath = photoId ? await removePhoto(coupleId, photoId) : false;
    if (blobPath) await deletePhotos([blobPath]).catch((e) => console.error('could not delete the photo file', e.message));
    return res.status(200).json(await state());
  }

  const input = body(req);
  if (req.method === 'PATCH' && input.action === 'item') {
    const p = cleanItem(input, true);
    const [row] = await sql`select id, photo_id as "photoId" from items where couple_id = ${coupleId} and id = ${input.id}`;
    if (!row) return res.status(404).json({ error: 'error.notFound' });
    await checkPhoto(coupleId, p.photoId);
    await sql`update items set
      title = coalesce(${p.title ?? null}, title), memo = coalesce(${p.memo ?? null}, memo),
      done = coalesce(${p.done ?? null}, done),
      amount = case when ${'amount' in p} then ${p.amount ?? null}::int else amount end,
      day = case when ${'day' in p} then ${p.day ?? null}::date else day end,
      lat = case when ${'lat' in p} then ${p.lat ?? null}::float8 else lat end,
      lng = case when ${'lng' in p} then ${p.lng ?? null}::float8 else lng end,
      photo_id = case when ${'photoId' in p} then ${p.photoId ?? null}::uuid else photo_id end,
      rating = case when ${'rating' in p} then ${p.rating ?? null}::smallint else rating end
      where couple_id = ${coupleId} and id = ${input.id}`;
    if ('photoId' in p && row.photoId && row.photoId !== p.photoId) await dropReplaced(coupleId, row.photoId);
    return res.status(200).json(await state());
  }
  if (req.method !== 'POST') return methodNotAllowed(res, ['GET', 'POST', 'PATCH', 'DELETE']);

  if (input.action === 'item') {
    const p = cleanItem(input);
    await checkPhoto(coupleId, p.photoId);
    // 화면이 정한 id 로 다시 보낸 것은 한 줄로. 고치는 것은 같은 달력의 줄뿐이고, 남이 쓰는 id 면 새 id 로 적습니다
    const add = (id) => sql`insert into items (id, couple_id, kind, title, memo, done, amount, day, lat, lng, photo_id, rating, member)
      values (coalesce(${id}::uuid, gen_random_uuid()), ${coupleId}, ${p.kind}, ${p.title ?? ''}, ${p.memo ?? ''}, ${p.done ?? false}, ${p.amount ?? null},
              ${p.day ?? null}, ${p.lat ?? null}, ${p.lng ?? null}, ${p.photoId ?? null}, ${p.rating ?? null}, ${slot})
      on conflict (id) do update set photo_id = excluded.photo_id
        where items.couple_id = excluded.couple_id
      returning id`;
    const id = UUID.test(String(input.id)) ? input.id : null;
    const [before] = id ? await sql`select photo_id as "photoId" from items where couple_id = ${coupleId} and id = ${id}` : [];
    if (!(await add(id)).length) await add(null);
    if (before?.photoId && before.photoId !== (p.photoId ?? null)) await dropReplaced(coupleId, before.photoId);
    return res.status(201).json(await state());
  }
  if (input.action === 'answer') {
    const text = String(input.text ?? '').trim().slice(0, 1000);
    if (!text) throw new ValidationError('error.answerRequired');
    // 화면이 보여 준 질문의 날짜에 답을 답니다. 자정 전에 열어 둔 화면이 있어 어제까지 받고,
    // 날짜를 안 보내는 옛 화면은 오늘로 둡니다
    const asked = input.day || day;
    const yesterday = new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10);
    if (asked !== day && asked !== yesterday) throw new ValidationError('error.badDate');
    await sql`insert into answers (couple_id, qday, member, text) values (${coupleId}, ${asked}, ${slot}, ${text})
      on conflict (couple_id, qday, member) do update set text = excluded.text`;
    const s = await state();
    const [theirs] = await sql`select 1 from answers where couple_id = ${coupleId} and qday = ${asked} and member = ${other(slot)}`;
    if (!theirs) {
      const name = settings.names?.[slot] || '';
      await notifyAll(coupleId, { title: '💬', body: `${name} ✓ ${questionFor(asked, settings.locale)}` }, `answer-${asked}`, { except: slot, question: true });
    }
    return res.status(200).json(s);
  }
  if (input.action === 'nudge') {
    // 하루 지난 콕은 셀 일이 없으니 지웁니다 (개인정보처리방침: 하루 보관)
    await sql`delete from nudges where couple_id = ${coupleId} and at < now() - interval '24 hours'`;
    if ((await nudgesLeft(coupleId, slot)) <= 0) return res.status(429).json({ error: 'error.nudgeLimit' });
    await sql`insert into nudges (couple_id, member) values (${coupleId}, ${slot})`;
    const name = settings.names?.[slot] || '';
    await notifyAll(coupleId, { title: '💗', body: `${name} 👉` }, 'nudge', { except: slot });
    return res.status(200).json(await state());
  }
  if (input.action === 'location') {
    if (!input.on) {
      await sql`delete from locations where couple_id = ${coupleId} and member = ${slot}`;
    } else {
      const p = cleanItem({ kind: 'place', title: 'x', lat: input.lat, lng: input.lng }, true);
      if (p.lat == null || p.lng == null) throw new ValidationError('error.badPlace');
      await sql`insert into locations (couple_id, member, lat, lng, at) values (${coupleId}, ${slot}, ${p.lat}, ${p.lng}, now())
        on conflict (couple_id, member) do update set lat = excluded.lat, lng = excluded.lng, at = now()`;
    }
    return res.status(200).json(await state());
  }
  throw new ValidationError('error.badAction');
});
