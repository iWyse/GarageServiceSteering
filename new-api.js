// API новой версии сайта (public/new.html). Работает с той же базой, что и старая.
//
// Главные правила:
//  * существующие таблицы не меняются. Всё, чего нет в старой версии (деление
//    работы между мастерами, цена «от–до», учёт прихода и списания, архив заказов,
//    журнал склада, фото расходников, настройки), лежит в отдельных таблицах v2_*.
//    Поэтому старая версия не может это стереть, а откат кода ничего не теряет;
//  * новая версия присылает только изменённые поля вместе с прежними значениями.
//    Если поле успели поменять в другом месте — отвечаем 409 и ничего не пишем;
//  * всё, что прислано одним запросом, сохраняется целиком или не сохраняется вовсе.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import db from './db.js';

db.exec(`
  -- Дополнительные данные к записям старых таблиц: kind — repair | queue | note | cons
  CREATE TABLE IF NOT EXISTS v2_extra (
    kind TEXT NOT NULL,
    id INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (kind, id)
  );
  -- Архив удалённых заказов: заказ целиком, id прежний
  CREATE TABLE IF NOT EXISTS v2_archive (
    id INTEGER PRIMARY KEY,
    data TEXT NOT NULL
  );
  -- Журнал движений склада
  CREATE TABLE IF NOT EXISTS v2_stock_log (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    data TEXT NOT NULL
  );
  -- Настройки новой версии: поставщики, работники, автопроверка и т. п.
  CREATE TABLE IF NOT EXISTS v2_kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  -- Фото расходников и только что загруженные фото (фото заметок — в staff_note_photos)
  CREATE TABLE IF NOT EXISTS v2_photos (
    id TEXT PRIMARY KEY,
    mime TEXT NOT NULL,
    data BLOB NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );
  -- Уже выполненные запросы: повтор после обрыва связи не сохранит данные дважды
  -- Дополнительные аккаунты владельца (основной — в .env). Сам пароль не хранится
  CREATE TABLE IF NOT EXISTS v2_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone TEXT NOT NULL UNIQUE,
    salt TEXT NOT NULL,
    hash TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );
  -- Какой аккаунт открыл вход; вместо самого ключа входа — его хеш
  CREATE TABLE IF NOT EXISTS v2_account_sessions (
    token_hash TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL
  );
  -- Настройки интерфейса каждого аккаунта (0 — основной)
  CREATE TABLE IF NOT EXISTS v2_prefs (
    account_id INTEGER PRIMARY KEY,
    ver INTEGER NOT NULL,
    data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS v2_batches (
    id TEXT PRIMARY KEY,
    touched TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );
`);
db.exec(`DELETE FROM v2_batches WHERE created_at < datetime('now', '-2 days')`);

const str = (v) => (v === null || v === undefined ? '' : String(v));
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const parse = (s, def) => {
  try {
    const v = JSON.parse(s);
    return v === null || v === undefined ? def : v;
  } catch {
    return def;
  }
};

// Одинаковая запись значения на сервере и в браузере (см. canon в new-live.js):
// ключи по алфавиту, отсутствующее значение равно null.
function canon(v) {
  if (v === undefined || v === null) return 'null';
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (typeof v === 'object') {
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

class ApiError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}
const conflict = (kind, id) => new ApiError(409, 'Эту запись уже изменили в другом месте', { kind, id });

// ---------- Дополнительные данные ----------
const extraSelect = db.prepare('SELECT data FROM v2_extra WHERE kind = ? AND id = ?');
const getExtra = (kind, id) => parse(extraSelect.get(kind, id)?.data, {});
function setExtra(kind, id, data) {
  const clean = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined && v !== null));
  if (!Object.keys(clean).length) db.prepare('DELETE FROM v2_extra WHERE kind = ? AND id = ?').run(kind, id);
  else {
    db.prepare(
      'INSERT INTO v2_extra (kind, id, data) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data'
    ).run(kind, id, JSON.stringify(clean));
  }
}
function allExtra(kind) {
  return new Map(db.prepare('SELECT id, data FROM v2_extra WHERE kind = ?').all(kind).map((r) => [r.id, parse(r.data, {})]));
}

const getKv = (key, def) => parse(db.prepare('SELECT value FROM v2_kv WHERE key = ?').get(key)?.value, def);
const setKv = (key, value) =>
  db
    .prepare('INSERT INTO v2_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));

// ---------- Строки работ и запчастей ----------
// Поля, которые понимает старая версия, остаются в works/parts (тот же набор, что
// normalizeRepairItems в server.js), остальные — в v2_extra, в том же порядке строк.
const ITEM_EXTRA = ['price_max', 'split', 'split_even', 'pid', 'arrived', 'stockIn', 'plKey', 'pl'];

function baseItem(it) {
  const out = { name: str(it.name).trim(), price: num(it.price) };
  if (it.article !== undefined) out.article = str(it.article).trim();
  if (it.brand !== undefined) out.brand = str(it.brand).trim();
  if (it.qty !== undefined) out.qty = num(it.qty);
  if (it.received !== undefined) out.received = !!it.received;
  if (it.supplier !== undefined) out.supplier = str(it.supplier).trim();
  if (it.analogGroup) out.analogGroup = str(it.analogGroup).trim();
  if (it.analogSelected !== undefined) out.analogSelected = !!it.analogSelected;
  if (it.included === false) out.included = false;
  if (it.master !== undefined) out.master = str(it.master).trim();
  if (it.reportExcluded !== undefined) out.reportExcluded = !!it.reportExcluded;
  return out;
}

function splitItems(items) {
  const base = [];
  const extra = [];
  for (const it of Array.isArray(items) ? items : []) {
    if (!it || typeof it !== 'object') continue;
    const b = baseItem(it);
    if (!b.name && !b.price) continue;
    const x = { n: b.name, a: b.article || '', p: b.price };
    for (const k of ITEM_EXTRA) if (it[k] !== undefined && it[k] !== null) x[k] = it[k];
    base.push(b);
    extra.push(x);
  }
  return { base, extra };
}

// Старая версия могла поменять порядок строк, название или цену — находим «свою»
// строку сначала точно, потом по артикулу, потом по месту в списке.
function matchExtras(base, extra) {
  const used = new Set();
  const found = new Array(base.length).fill(null);
  const pass = (test) =>
    base.forEach((b, i) => {
      if (found[i]) return;
      const order = [i, ...extra.keys()];
      const j = order.find((k) => k < extra.length && !used.has(k) && test(b, extra[k], i, k));
      if (j === undefined) return;
      used.add(j);
      found[i] = extra[j];
    });
  pass((b, x) => b.name === x.n && (b.article || '') === x.a && b.price === x.p);
  pass((b, x) => b.name === x.n && (b.article || '') === x.a);
  pass((b, x) => !!x.a && (b.article || '') === x.a);
  pass((b, x, i, k) => i === k && b.name === x.n);
  pass((b, x, i, k) => i === k && !x.a && !b.article && b.price === x.p);
  return found;
}

// Цену работы изменили в старой версии: доли мастеров пересчитываются под новую сумму.
function rescaleSplit(split, even, price) {
  const cents = Math.round(price * 100);
  const sum = split.reduce((s, x) => s + num(x.price), 0);
  let left = cents;
  return split.map((x, i) => {
    const share =
      i === split.length - 1 ? left : even || !sum ? Math.floor(cents / split.length) : Math.round((cents * num(x.price)) / sum);
    left -= share;
    return { ...x, price: share / 100 };
  });
}

function joinItems(baseJson, extra, { parts, owner, inReport }) {
  const base = parse(baseJson, []).filter((x) => x && typeof x === 'object');
  const found = matchExtras(base, Array.isArray(extra) ? extra : []);
  return base.map((b, i) => {
    const x = found[i];
    const it = { ...b };
    if (x) {
      for (const k of ITEM_EXTRA) if (x[k] !== undefined) it[k] = x[k];
      if (x.p !== b.price) {
        // Цену поправили в старой версии — она точная, диапазона больше нет.
        delete it.price_max;
        if (Array.isArray(it.split)) it.split = rescaleSplit(it.split, it.split_even, b.price);
      }
    }
    if (inReport) delete it.price_max;
    if (parts) {
      if (owner && !it.pid) it.pid = `${owner}.${i}`;
      // Отмечена «на складе» в старой версии: приход задним числом не считаем.
      if (owner && it.received && !it.arrived) it.arrived = true;
      // Без пары pid не должен повторяться.
    }
    return it;
  });
}
function uniquePids(items) {
  const seen = new Set();
  items.forEach((it, i) => {
    if (it.pid !== undefined && seen.has(it.pid)) it.pid = `${it.pid}~${i}`;
    if (it.pid !== undefined) seen.add(it.pid);
  });
  return items;
}

// ---------- Виды записей ----------
// read(row) — как запись видит браузер; fields — что ему разрешено менять.
const local = (col) => `datetime(${col}, 'localtime')`;
const catName = () => new Map(db.prepare('SELECT id, name FROM warehouse_categories').all().map((c) => [c.id, c.name]));
const PHONE_PREFIX = 'PHONE:';
const trimStr = (v) => str(v).trim();

function insertRow(table, values) {
  const keys = Object.keys(values);
  db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(
    ...keys.map((k) => values[k])
  );
}
function updateRow(table, id, values) {
  const keys = Object.keys(values);
  if (!keys.length) return;
  db.prepare(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => values[k]), id);
}
const touchClient = (id) => db.prepare(`UPDATE clients SET updated_at = datetime('now') WHERE id = ?`).run(id);

// Простая таблица: каждое поле — колонка (c) с приведением типа (w) и чтением (r).
function tableKind({ table, select, cols, afterWrite, create = {}, checkDelete, afterDelete }) {
  const toColumns = (set) => {
    const out = {};
    for (const [f, v] of Object.entries(set)) {
      const col = cols[f];
      if (col) out[col.c || f] = col.w(v);
    }
    return out;
  };
  return {
    fields: Object.keys(cols),
    all: () => db.prepare(`${select} ORDER BY t.id`).all().map((row) => ({ id: row.id, ...readCols(row) })),
    get: (id) => {
      const row = db.prepare(`${select} WHERE t.id = ?`).get(id);
      return row ? { id: row.id, ...readCols(row) } : null;
    },
    create: (id, set) => {
      const defaults = {};
      for (const [f, col] of Object.entries(cols)) if (col.req !== undefined && set[f] === undefined) defaults[f] = col.req;
      insertRow(table, { id, ...create, ...toColumns({ ...defaults, ...set }) });
      afterWrite?.(id, set);
    },
    update: (id, set) => {
      updateRow(table, id, toColumns(set));
      afterWrite?.(id, set);
    },
    remove: (id, op, batch) => {
      checkDelete?.(id, batch);
      const before = afterDelete ? db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) : null;
      db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
      if (before) afterDelete(before);
    },
  };
  function readCols(row) {
    const out = {};
    for (const [f, col] of Object.entries(cols)) out[f] = col.r ? col.r(row[col.c || f], row) : str(row[col.c || f]);
    return Object.assign(out, readExtraCols(row));
  }
  function readExtraCols(row) {
    const out = {};
    for (const k of Object.keys(row)) if (k.startsWith('ro_')) out[k.slice(3)] = str(row[k]);
    return out;
  }
}
const S = { w: trimStr };
const RAW = { w: str };
const VIN = { w: (v) => str(v).trim().toUpperCase() };
const REF = { w: (v) => (Number(v) ? Number(v) : null), r: (v) => v ?? null };

const dateTimeParts = (v) => ({ updated: str(v).slice(0, 10), time: str(v).slice(11, 16) });

// Запись ремонта и заказ: строки работ/запчастей + дополнительные данные.
const ORDER_TEXT = ['title', 'date', 'parts_eta', 'notes'];

function repairDto(row, extra) {
  const inReport = !!row.in_report;
  const out = {
    id: row.id,
    client_id: row.client_id,
    title: str(row.title),
    date: str(row.date),
    mileage: row.mileage ?? '',
    master: str(row.master),
    parts_eta: str(row.parts_eta),
    advance: num(row.advance),
    notes: str(row.notes),
    in_report: inReport ? 1 : 0,
    report_hidden: row.report_hidden ? 1 : 0,
    works: joinItems(row.works, extra.works, { inReport }),
    parts: joinItems(row.parts, extra.parts, { parts: true }),
  };
  if (extra.job) out.job = extra.job;
  if (extra.stock_use) out.stock_use = extra.stock_use;
  out.stock_deducted = row.stock_deducted ? 1 : 0;
  // Запчасти списала старая версия (или их учли раньше) — новая их не трогает.
  if ((inReport || row.stock_deducted) && !extra.stock_use && !extra.tracked) out.stock_legacy = true;
  return out;
}

function queueDto(row, extra) {
  const out = {
    id: row.id,
    name: str(row.name),
    phone: str(row.phone),
    car_make: str(row.car_make),
    car_model: str(row.car_model),
    plate: str(row.plate),
    vin: str(row.vin),
    tag: str(row.tag),
    status: row.status || 'waiting',
    title: str(row.title),
    date: str(row.date),
    mileage: row.mileage ?? '',
    parts_eta: str(row.parts_eta),
    advance: num(row.advance),
    notes: str(row.notes),
    works: joinItems(row.works, extra.works, {}),
    parts: uniquePids(joinItems(row.parts, extra.parts, { parts: true, owner: `q${row.id}` })),
  };
  if (extra.job) out.job = extra.job;
  return out;
}

function orderColumns(set, texts) {
  const out = {};
  for (const f of texts) if (f in set) out[f] = f === 'notes' || f === 'parts_eta' ? str(set[f]) : trimStr(set[f]);
  if ('mileage' in set) out.mileage = Number(set.mileage) ? Number(set.mileage) : null;
  if ('advance' in set) out.advance = num(set.advance);
  return out;
}

const repairs = {
  fields: ['client_id', ...ORDER_TEXT, 'mileage', 'master', 'advance', 'in_report', 'report_hidden', 'works', 'parts', 'job', 'stock_use'],
  all: () => {
    const extra = allExtra('repair');
    return db.prepare('SELECT * FROM repair_records ORDER BY id').all().map((r) => repairDto(r, extra.get(r.id) || {}));
  },
  get: (id) => {
    const row = db.prepare('SELECT * FROM repair_records WHERE id = ?').get(id);
    return row ? repairDto(row, getExtra('repair', id)) : null;
  },
  create: (id, set) => {
    if (!db.prepare('SELECT 1 FROM clients WHERE id = ?').get(Number(set.client_id) || 0)) throw conflict('clients', set.client_id);
    insertRow('repair_records', { id, client_id: Number(set.client_id), date: '', works: '[]', parts: '[]' });
    repairs.update(id, set);
  },
  update: (id, set) => {
    const before = db.prepare('SELECT * FROM repair_records WHERE id = ?').get(id);
    const dto = repairDto(before, getExtra('repair', id));
    const extra = getExtra('repair', id);
    const cols = orderColumns(set, ORDER_TEXT);
    if ('master' in set) cols.master = trimStr(set.master);
    if ('report_hidden' in set) cols.report_hidden = set.report_hidden ? 1 : 0;
    if ('in_report' in set) cols.in_report = set.in_report ? 1 : 0;
    for (const list of ['works', 'parts']) {
      // Строки всегда пишем парой, чтобы дополнительные данные точно совпадали с основными.
      const r = splitItems(list in set ? set[list] : dto[list]);
      if (list in set) cols[list] = JSON.stringify(r.base);
      if (list in set) extra[list] = r.extra;
    }
    if ('job' in set) extra.job = set.job || undefined;
    if ('stock_use' in set) extra.stock_use = set.stock_use && typeof set.stock_use === 'object' ? set.stock_use : undefined;
    const inReport = 'in_report' in set ? !!set.in_report : !!before.in_report;
    // Новая версия сама ведёт списание по этой записи. stock_deducted = 1 нужен,
    // чтобы старая версия не списала те же запчасти второй раз.
    if (inReport && !before.in_report && !before.stock_deducted) extra.tracked = 1;
    if (extra.stock_use) extra.tracked = 1;
    if (inReport || extra.stock_use) cols.stock_deducted = 1;
    updateRow('repair_records', id, cols);
    setExtra('repair', id, extra);
    touchClient(before.client_id);
  },
  remove: (id) => {
    const row = db.prepare('SELECT client_id FROM repair_records WHERE id = ?').get(id);
    db.prepare('DELETE FROM repair_records WHERE id = ?').run(id);
    setExtra('repair', id, {});
    if (row) touchClient(row.client_id);
  },
};

const QUEUE_TEXT = ['name', 'phone', 'car_make', 'car_model', 'plate', 'tag', ...ORDER_TEXT];
const queue = {
  fields: [...QUEUE_TEXT, 'vin', 'mileage', 'advance', 'works', 'parts', 'job'],
  all: () => {
    const extra = allExtra('queue');
    return db.prepare('SELECT * FROM queue_entries ORDER BY id').all().map((r) => queueDto(r, extra.get(r.id) || {}));
  },
  get: (id) => {
    const row = db.prepare('SELECT * FROM queue_entries WHERE id = ?').get(id);
    return row ? queueDto(row, getExtra('queue', id)) : null;
  },
  create: (id, set) => {
    insertRow('queue_entries', { id, name: trimStr(set.name), status: set.status === 'arrived' ? 'arrived' : 'waiting', works: '[]', parts: '[]' });
    queue.update(id, set);
  },
  update: (id, set) => {
    const extra = getExtra('queue', id);
    const cols = orderColumns(set, QUEUE_TEXT);
    if ('vin' in set) cols.vin = str(set.vin).trim().toUpperCase();
    for (const list of ['works', 'parts']) {
      if (!(list in set)) continue;
      const r = splitItems(set[list]);
      cols[list] = JSON.stringify(r.base);
      extra[list] = r.extra;
      // Статус для старой версии: все запчасти отмечены пришедшими.
      if (list === 'parts') {
        const named = r.base.filter((p) => p.name);
        if (named.length) cols.status = named.every((p) => p.received) ? 'arrived' : 'waiting';
      }
    }
    if ('job' in set) extra.job = set.job || undefined;
    updateRow('queue_entries', id, cols);
    setExtra('queue', id, extra);
  },
  remove: (id) => {
    db.prepare('DELETE FROM queue_entries WHERE id = ?').run(id);
    setExtra('queue', id, {});
  },
};

// Фото: 'n12' — фото заметки из staff_note_photos, 'r5' — фото из заявки клиента,
// остальное — v2_photos.
const PHOTO_ID = /^[A-Za-z0-9-]{3,60}$/;
const PHOTOS_MAX = 12;

function notePhotoIds(noteId) {
  return db.prepare('SELECT id FROM staff_note_photos WHERE note_id = ? ORDER BY id').all(noteId).map((p) => `n${p.id}`);
}
function checkPhotoList(list) {
  const ids = [...new Set((Array.isArray(list) ? list : []).map(String))];
  if (ids.length > PHOTOS_MAX) throw new ApiError(400, `Можно добавить не больше ${PHOTOS_MAX} фото`);
  return ids;
}
// Новые фото заметки переносим туда, где их видит и старая версия.
function saveNotePhotos(noteId, list) {
  const ids = checkPhotoList(list);
  const keep = new Set(ids);
  for (const have of notePhotoIds(noteId)) {
    if (!keep.has(have)) db.prepare('DELETE FROM staff_note_photos WHERE id = ? AND note_id = ?').run(Number(have.slice(1)), noteId);
  }
  const now = new Set(notePhotoIds(noteId));
  for (const id of ids) {
    if (now.has(id) || /^n\d+$/.test(id)) continue;
    const p = db.prepare('SELECT mime, data FROM v2_photos WHERE id = ?').get(id);
    if (!p) throw new ApiError(400, 'Фото не загрузилось, добавьте его ещё раз');
    db.prepare('INSERT INTO staff_note_photos (note_id, mime, data) VALUES (?, ?, ?)').run(noteId, p.mime, p.data);
    db.prepare('DELETE FROM v2_photos WHERE id = ?').run(id);
  }
}

function noteDto(row, extra, photos) {
  const out = { id: row.id, text: str(row.text), tag: extra.auto ? 'auto' : row.tag === 'urgent' ? 'urgent' : 'normal', photos };
  if (extra.autoText) out.autoText = extra.autoText;
  if (extra.stockItem) out.stockItem = extra.stockItem;
  return { ...out, ...dateTimeParts(row.upd) };
}
const NOTE_SELECT = `SELECT t.*, ${local('COALESCE(t.updated_at, t.created_at)')} AS upd FROM staff_notes t`;
const notes = {
  fields: ['text', 'tag', 'photos', 'autoText', 'stockItem'],
  all: () => {
    const extra = allExtra('note');
    const photos = new Map();
    for (const p of db.prepare('SELECT id, note_id FROM staff_note_photos ORDER BY id').all()) {
      if (!photos.has(p.note_id)) photos.set(p.note_id, []);
      photos.get(p.note_id).push(`n${p.id}`);
    }
    return db.prepare(`${NOTE_SELECT} ORDER BY t.id`).all().map((r) => noteDto(r, extra.get(r.id) || {}, photos.get(r.id) || []));
  },
  get: (id) => {
    const row = db.prepare(`${NOTE_SELECT} WHERE t.id = ?`).get(id);
    return row ? noteDto(row, getExtra('note', id), notePhotoIds(id)) : null;
  },
  create: (id, set) => {
    // Одно и то же автоматическое событие могут заметить сразу два открытых окна.
    if (set.tag === 'auto' || set.stockItem) {
      const same = db
        .prepare(`SELECT 1 FROM staff_notes WHERE text = ? AND created_at > datetime('now', '-10 minutes')`)
        .get(trimStr(set.text));
      if (same) return;
    }
    insertRow('staff_notes', { id, text: trimStr(set.text) });
    notes.update(id, set);
  },
  update: (id, set) => {
    const extra = getExtra('note', id);
    const cols = {};
    if ('text' in set) cols.text = trimStr(set.text);
    if ('tag' in set) {
      cols.tag = set.tag === 'urgent' ? 'urgent' : 'normal';
      extra.auto = set.tag === 'auto' ? 1 : undefined;
    }
    if ('autoText' in set) extra.autoText = set.autoText || undefined;
    if ('stockItem' in set) extra.stockItem = Number(set.stockItem) || undefined;
    updateRow('staff_notes', id, cols);
    if ('text' in set || 'tag' in set || 'photos' in set) db.prepare(`UPDATE staff_notes SET updated_at = datetime('now') WHERE id = ?`).run(id);
    if ('photos' in set) saveNotePhotos(id, set.photos);
    setExtra('note', id, extra);
  },
  remove: (id) => {
    db.prepare('DELETE FROM staff_note_photos WHERE note_id = ?').run(id);
    db.prepare('DELETE FROM staff_notes WHERE id = ?').run(id);
    setExtra('note', id, {});
  },
};

// Расходники: фото лежат в v2_photos, список их id — в v2_extra.
const consumablesBase = tableKind({
  table: 'consumables',
  select: 'SELECT t.* FROM consumables t',
  cols: { name: S, article: S, category: { c: 'category_id', ...REF } },
});
const dropPhotos = (ids) => ids.forEach((id) => db.prepare('DELETE FROM v2_photos WHERE id = ?').run(id));
const withConsPhotos = (dto, extra) => (dto ? { ...dto, photos: Array.isArray(extra?.photos) ? extra.photos : [] } : null);
const ci = {
  fields: [...consumablesBase.fields, 'photos'],
  all: () => {
    const extra = allExtra('cons');
    return consumablesBase.all().map((d) => withConsPhotos(d, extra.get(d.id)));
  },
  get: (id) => withConsPhotos(consumablesBase.get(id), getExtra('cons', id)),
  create: (id, set) => {
    consumablesBase.create(id, set);
    if ('photos' in set) ci.savePhotos(id, set.photos);
  },
  update: (id, set) => {
    consumablesBase.update(id, set);
    if ('photos' in set) ci.savePhotos(id, set.photos);
  },
  savePhotos: (id, list) => {
    const ids = checkPhotoList(list);
    const before = getExtra('cons', id).photos || [];
    for (const p of ids) {
      if (!PHOTO_ID.test(p) || !db.prepare('SELECT 1 FROM v2_photos WHERE id = ?').get(p)) {
        throw new ApiError(400, 'Фото не загрузилось, добавьте его ещё раз');
      }
    }
    dropPhotos(before.filter((p) => !ids.includes(p)));
    setExtra('cons', id, { photos: ids.length ? ids : undefined });
  },
  remove: (id) => {
    dropPhotos(getExtra('cons', id).photos || []);
    setExtra('cons', id, {});
    consumablesBase.remove(id);
  },
};

const jsonKind = (table, write) => ({
  fields: ['doc'],
  all: () => db.prepare(`SELECT id, data FROM ${table} ORDER BY id`).all().map((r) => ({ id: r.id, doc: parse(r.data, {}) })),
  get: (id) => {
    const r = db.prepare(`SELECT id, data FROM ${table} WHERE id = ?`).get(id);
    return r ? { id: r.id, doc: parse(r.data, {}) } : null;
  },
  create: (id, set) => write(id, set.doc),
  update: (id, set) => {
    if ('doc' in set) db.prepare(`UPDATE ${table} SET data = ? WHERE id = ?`).run(JSON.stringify(set.doc), id);
  },
  remove: (id) => {
    db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
  },
});

const TO_TEXT = [
  'car_model', 'tag', 'oil_spec', 'oil_volume', 'oil_article', 'oil_filter_brand', 'oil_filter_article',
  'air_filter_brand', 'air_filter_article', 'cabin_filter_brand', 'cabin_filter_article',
];
const jsonList = (map) => ({
  w: (v) => JSON.stringify((Array.isArray(v) ? v : []).map(map).filter((x) => x.name)),
  r: (v) => parse(v, []),
  req: [],
});
const partRef = (x) => ({ name: trimStr(x?.name), brand: trimStr(x?.brand), article: trimStr(x?.article) });

// Машина разового клиента в таблице — одной строкой (walkin_car), её показывает и старая версия.
// Марка, модель и номер по отдельности лежат в v2_extra; если они разошлись со строкой, браузер
// берёт данные из неё (walkinCar в new.html).
function withWalkinSplit(baseKind) {
  const join = (dto, extra) => (dto && extra?.split ? { ...dto, walkin_split: extra.split } : dto);
  const write = (id, set) => {
    if (!('walkin_split' in set)) return;
    const s = set.walkin_split;
    const ok = s && typeof s === 'object';
    setExtra('appt', id, { split: ok ? { make: trimStr(s.make), model: trimStr(s.model), plate: trimStr(s.plate) } : undefined });
  };
  return {
    ...baseKind,
    fields: [...baseKind.fields, 'walkin_split'],
    all: () => {
      const extra = allExtra('appt');
      return baseKind.all().map((d) => join(d, extra.get(d.id)));
    },
    get: (id) => join(baseKind.get(id), getExtra('appt', id)),
    create: (id, set) => {
      baseKind.create(id, set);
      setExtra('appt', id, {});
      write(id, set);
    },
    update: (id, set) => {
      baseKind.update(id, set);
      write(id, set);
    },
    remove: (id, op, batch) => {
      baseKind.remove(id, op, batch);
      setExtra('appt', id, {});
    },
  };
}

const KINDS = {
  clients: tableKind({
    table: 'clients',
    select: `SELECT t.*, p.notes AS ro_client_notes, ${local('COALESCE(t.updated_at, t.created_at)')} AS ro_updated_at
             FROM clients t LEFT JOIN client_car_profiles p ON t.vin != '' AND UPPER(t.vin) = p.vin`,
    cols: { name: S, phone: RAW, car_make: RAW, car_model: RAW, plate: RAW, tag: RAW, vin: VIN, notes: RAW },
    afterWrite: (id) => touchClient(id),
    // Вместе с клиентом база удаляет его историю и записи. Если там появилось то,
    // чего это окно ещё не видело, — не удаляем.
    checkDelete: (id, batch) => {
      const gone = (kind) => new Set(batch.filter((o) => o.k === kind && o.del).map((o) => Number(o.id)));
      const rep = gone('repairs');
      const app = gone('appointments');
      if (db.prepare('SELECT id FROM repair_records WHERE client_id = ?').all(id).some((r) => !rep.has(r.id))) throw conflict('clients', id);
      if (db.prepare('SELECT id FROM appointments WHERE client_id = ?').all(id).some((r) => !app.has(r.id))) throw conflict('clients', id);
    },
  }),
  appointments: withWalkinSplit(tableKind({
    table: 'appointments',
    select: 'SELECT t.* FROM appointments t',
    cols: {
      client_id: REF,
      walkin_name: S,
      walkin_phone: RAW,
      walkin_car: RAW,
      vin: VIN,
      date: RAW,
      time: RAW,
      service: RAW,
      status: { w: str, r: (v) => (['planned', 'in_progress', 'done', 'cancelled'].includes(v) ? v : 'planned') },
      notes: RAW,
    },
    create: { vin: '' },
  })),
  repairs,
  archive: jsonKind('v2_archive', (id, doc) => db.prepare('INSERT INTO v2_archive (id, data) VALUES (?, ?)').run(id, JSON.stringify(doc || {}))),
  queue,
  warehouse: tableKind({
    table: 'warehouse_items',
    select: 'SELECT t.*, c.name AS cat_name FROM warehouse_items t LEFT JOIN warehouse_categories c ON c.id = t.category_id',
    cols: {
      name: S,
      brand: S,
      article: S,
      qty: { w: (v) => Math.max(0, Math.floor(num(v))), r: (v) => num(v) },
      price: { w: (v) => Math.max(0, num(v)), r: (v) => num(v) },
      cat: {
        c: 'category_id',
        w: (v) => [...catName()].find(([, n]) => n === str(v))?.[0] ?? null,
        r: (_, row) => str(row.cat_name),
      },
      fits: { c: 'applicability', ...S },
      loc: { c: 'location', ...S },
      note: { c: 'notes', ...RAW },
      is_new: { w: (v) => (v ? 1 : 0), r: (v) => (v ? 1 : 0) },
      plKey: { c: 'pl_key', w: (v) => str(v) || null, r: (v) => v || undefined },
    },
    afterWrite: (id) => db.prepare(`UPDATE warehouse_items SET updated_at = datetime('now') WHERE id = ?`).run(id),
    // Чтобы «Из Профит-Лиги» не загрузила удалённую позицию ещё раз (как writeOffWarehouse).
    afterDelete: (row) => {
      if (row.pl_key) db.prepare('INSERT OR IGNORE INTO warehouse_pl_consumed (pl_key) VALUES (?)').run(row.pl_key);
    },
  }),
  to: tableKind({
    table: 'to_articles',
    select: 'SELECT t.* FROM to_articles t',
    cols: { car_make: S, ...Object.fromEntries(TO_TEXT.map((f) => [f, S])), extra_items: jsonList(partRef), notes: RAW },
  }),
  cs: tableKind({ table: 'consumable_sections', select: 'SELECT t.* FROM consumable_sections t', cols: { name: S } }),
  cc: tableKind({
    table: 'consumable_categories',
    select: 'SELECT t.* FROM consumable_categories t',
    cols: { name: S, section: { c: 'section_id', ...REF } },
  }),
  ci,
  kits: tableKind({
    table: 'part_kits',
    select: 'SELECT t.* FROM part_kits t',
    cols: {
      name: S,
      parts: { c: 'items', ...jsonList(partRef) },
      works: jsonList((w) => ({ name: trimStr(w?.name), price: num(w?.price) })),
    },
  }),
  notes,
  requests: {
    fields: ['is_read'],
    all: () => db.prepare(`${REQ_SELECT()} ORDER BY t.id DESC`).all().map(requestDto),
    get: (id) => {
      const row = db.prepare(`${REQ_SELECT()} WHERE t.id = ?`).get(id);
      return row ? requestDto(row) : null;
    },
    create: () => {
      throw new ApiError(400, 'Заявку создаёт только клиент');
    },
    update: (id, set) => {
      if ('is_read' in set) db.prepare('UPDATE client_requests SET is_read = ? WHERE id = ?').run(set.is_read ? 1 : 0, id);
    },
    remove: (id) => {
      db.prepare('DELETE FROM client_requests WHERE id = ?').run(id);
    },
  },
};
// Порядок: сначала то, на что ссылаются. Удаляем в обратном порядке.
const ORDER = Object.keys(KINDS);

function REQ_SELECT() {
  return `SELECT t.id, t.vin, t.message, t.is_read, (t.photo IS NOT NULL AND t.photo != '') AS has_photo, ${local('t.created_at')} AS created
          FROM client_requests t`;
}
function requestDto(r) {
  const byPhone = str(r.vin).startsWith(PHONE_PREFIX);
  const who = byPhone ? null : db.prepare('SELECT * FROM clients WHERE UPPER(vin) = ? LIMIT 1').get(r.vin);
  const prof = who || db.prepare('SELECT * FROM client_car_profiles WHERE vin = ?').get(r.vin) || {};
  const d = str(r.created);
  return {
    id: r.id,
    vin: byPhone ? '' : str(r.vin),
    name: str(prof.name),
    phone: str(prof.phone) || (byPhone ? `+${r.vin.slice(PHONE_PREFIX.length)}` : ''),
    car_make: str(prof.car_make),
    car_model: str(prof.car_model),
    plate: str(prof.plate),
    car: [prof.car_make, prof.car_model].filter(Boolean).join(' '),
    message: str(r.message),
    photo: !!r.has_photo,
    is_read: r.is_read ? 1 : 0,
    created: d ? `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)} ${d.slice(11, 16)}` : '',
  };
}

// ---------- Аккаунты ----------
const passwordHash = (password, salt) => crypto.scryptSync(password, Buffer.from(salt, 'hex'), 64);
const tokenHash = (token) => crypto.createHash('sha256').update(str(token)).digest('hex');
const PASSWORD_MAX = 200;

export function findAccount(phone, password) {
  if (!phone || typeof password !== 'string' || !password || password.length > PASSWORD_MAX) return null;
  const row = db.prepare('SELECT * FROM v2_accounts WHERE phone = ?').get(phone);
  if (!row) return null;
  return crypto.timingSafeEqual(passwordHash(password, row.salt), Buffer.from(row.hash, 'hex')) ? { id: row.id } : null;
}
export function bindSession(token, accountId) {
  db.prepare('INSERT OR REPLACE INTO v2_account_sessions (token_hash, account_id) VALUES (?, ?)').run(tokenHash(token), accountId);
}
export function unbindSession(token) {
  db.prepare('DELETE FROM v2_account_sessions WHERE token_hash = ?').run(tokenHash(token));
}
// Основной аккаунт — тот, чей вход не привязан к дополнительному.
const accountId = (token) => db.prepare('SELECT account_id FROM v2_account_sessions WHERE token_hash = ?').get(tokenHash(token))?.account_id ?? 0;
const isMain = (token) => accountId(token) === 0;

function addAccount(body, { mainPhone, normalizePhone }) {
  const phone = normalizePhone(str(body.phone));
  const password = body.password;
  if (!/^7\d{10}$/.test(phone)) throw new ApiError(400, 'Укажите телефон полностью, например +79001234567');
  if (typeof password !== 'string' || password.length < 4) throw new ApiError(400, 'Пароль должен быть не короче 4 символов');
  if (password.length > PASSWORD_MAX) throw new ApiError(400, 'Пароль слишком длинный');
  if (phone === mainPhone) throw new ApiError(400, 'Это телефон основного аккаунта');
  if (db.prepare('SELECT 1 FROM v2_accounts WHERE phone = ?').get(phone)) throw new ApiError(400, 'Аккаунт с таким телефоном уже есть');
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare('INSERT INTO v2_accounts (phone, salt, hash) VALUES (?, ?, ?)').run(phone, salt, passwordHash(password, salt).toString('hex'));
}

// Вместе с аккаунтом завершаем все его входы.
function removeAccount(id, sessions) {
  const gone = new Set(db.prepare('SELECT token_hash FROM v2_account_sessions WHERE account_id = ?').all(id).map((r) => r.token_hash));
  const tokens = [...sessions].filter((t) => gone.has(tokenHash(t)));
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const t of tokens) db.prepare('DELETE FROM sessions WHERE token = ?').run(t);
    db.prepare('DELETE FROM v2_account_sessions WHERE account_id = ?').run(id);
    db.prepare('DELETE FROM v2_prefs WHERE account_id = ?').run(id);
    db.prepare('DELETE FROM v2_accounts WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  for (const t of tokens) sessions.delete(t);
  for (const res of listeners) if (gone.has(res.tokenHash)) res.end();
}

const listAccounts = () => db.prepare('SELECT id, phone FROM v2_accounts ORDER BY id').all().map((r) => ({ id: r.id, phone: `+${r.phone}` }));

async function handleAccounts(req, res, pathname, { readBody, sendJSON, accounts }) {
  const main = isMain(accounts.token);
  if (pathname === '/api/new/accounts' && req.method === 'GET') {
    sendJSON(res, 200, main ? { main, list: listAccounts(), mainPhone: `+${accounts.mainPhone}` } : { main, list: [] });
    return;
  }
  if (!main) throw new ApiError(403, 'Управлять аккаунтами может только основной');
  const m = /^\/api\/new\/accounts\/(\d+)$/.exec(pathname);
  if (pathname === '/api/new/accounts' && req.method === 'POST') addAccount(await readBody(req), accounts);
  else if (m && req.method === 'DELETE') removeAccount(Number(m[1]), accounts.sessions);
  else throw new ApiError(404, 'Не найдено');
  sendJSON(res, 200, { ok: true });
}

// ---------- Настройки интерфейса аккаунта ----------
const PREF_FIELDS = ['nav', 'groups', 'tabs', 'dlg', 'accent', 'accent2', 'font', 'theme'];
const PREF_MAX = 20_000;
function readPrefs(account) {
  const row = db.prepare('SELECT ver, data FROM v2_prefs WHERE account_id = ?').get(account);
  return { account, ver: row?.ver || 0, data: row ? parse(row.data, null) : null };
}
function savePrefs(account, body) {
  // Страницу открыл один аккаунт, а вошли уже в другой: чужие настройки не трогаем.
  if (body.account !== account) throw new ApiError(409, 'На этом устройстве вошли в другой аккаунт');
  const src = body.data;
  if (!src || typeof src !== 'object' || Array.isArray(src)) throw new ApiError(400, 'Неверные настройки');
  const data = JSON.stringify(Object.fromEntries(PREF_FIELDS.filter((k) => src[k] !== undefined).map((k) => [k, src[k]])));
  if (data.length > PREF_MAX) throw new ApiError(400, 'Слишком много настроек');
  const ver = readPrefs(account).ver + 1;
  db.prepare('INSERT OR REPLACE INTO v2_prefs (account_id, ver, data) VALUES (?, ?, ?)').run(account, ver, data);
  for (const res of listeners) if (res.accountId === account) res.write(`event: prefs\ndata: ${ver}\n\n`);
  return { ver };
}

// Подбор пароля: 10 неверных попыток с одного адреса — пауза 15 минут.
const LOGIN_TRIES = 10;
const LOGIN_PAUSE = 15 * 60 * 1000;
const failedLogins = new Map();
function clientIp(req) {
  const ip = req.socket.remoteAddress || '';
  // Сайт работает за nginx на этом же сервере: настоящий адрес он передаёт в X-Real-IP.
  return /^(::1|::ffff:127\.|127\.)/.test(ip) ? str(req.headers['x-real-ip']) || ip : ip;
}
function failedNow(req) {
  const rec = failedLogins.get(clientIp(req));
  return rec && Date.now() - rec.at < LOGIN_PAUSE ? rec : null;
}
export const loginBlocked = (req) => (failedNow(req)?.count || 0) >= LOGIN_TRIES;
export function loginFailed(req) {
  if (failedLogins.size > 5000) {
    for (const [ip, rec] of failedLogins) if (Date.now() - rec.at >= LOGIN_PAUSE) failedLogins.delete(ip);
  }
  failedLogins.set(clientIp(req), { count: (failedNow(req)?.count || 0) + 1, at: Date.now() });
}
export const loginSucceeded = (req) => failedLogins.delete(clientIp(req));

// ---------- Кабинет клиента ----------
// Клиенту уходит только то, что видно в его кабинете: без мастеров, поставщиков,
// отметок отчёта и склада. Цена «от–до» остаётся, как в заказ-наряде.
const CLIENT_ITEM = ['name', 'price', 'price_max', 'qty', 'article', 'brand', 'analogGroup', 'analogSelected'];
const CLIENT_REPAIR = ['id', 'title', 'date', 'mileage', 'parts_eta', 'advance', 'notes'];
const only = (obj, keys) => Object.fromEntries(keys.filter((k) => obj[k] !== undefined && obj[k] !== null).map((k) => [k, obj[k]]));
export function clientView(profile) {
  return {
    ...profile,
    repairs: profile.repairs.map((r) => {
      const works = joinItems(JSON.stringify(r.works), getExtra('repair', r.id).works, { inReport: !!r.in_report });
      const list = (items) => items.filter((it) => it.included !== false).map((it) => only(it, CLIENT_ITEM));
      return { ...only(r, CLIENT_REPAIR), works: list(works), parts: list(r.parts) };
    }),
  };
}

// ---------- Одиночные значения ----------
const HOSTING_DEFAULT = '2027-05-01';
const hostingEnd = () => db.prepare(`SELECT value FROM app_settings WHERE key = 'hosting_end'`).get()?.value || HOSTING_DEFAULT;
const whCats = () =>
  db.prepare('SELECT name FROM warehouse_categories').all().map((c) => c.name).sort((a, b) => a.localeCompare(b, 'ru'));
const plSeen = () =>
  db
    .prepare('SELECT pl_key FROM warehouse_items WHERE pl_key IS NOT NULL UNION SELECT pl_key FROM warehouse_pl_consumed')
    .all()
    .map((r) => r.pl_key);

function singles() {
  return {
    whCats: whCats(),
    suppliers: getKv('suppliers', null),
    workers: getKv('workers', null),
    settings: { ...getKv('settings', {}), hostingEnd: hostingEnd() },
    qstat: getKv('qstat', null),
    plSeen: plSeen(),
  };
}

// Переименование — когда изменилось название на том же месте, иначе добавили/удалили.
function saveWhCats(next, prev) {
  const want = (Array.isArray(next) ? next : []).map(trimStr);
  if (want.some((n) => !n)) throw new ApiError(400, 'Введите название категории');
  if (new Set(want.map((n) => n.toLowerCase())).size !== want.length) throw new ApiError(400, 'Такая категория уже есть');
  if (want.length === prev.length) {
    const pairs = prev.map((p, i) => [p, want[i]]).filter(([p, w]) => p !== w && !want.includes(p) && !prev.includes(w));
    for (const [from, to] of pairs) db.prepare('UPDATE warehouse_categories SET name = ? WHERE name = ?').run(to, from);
  }
  const have = whCats();
  for (const name of have.filter((n) => !want.includes(n))) {
    const id = db.prepare('SELECT id FROM warehouse_categories WHERE name = ?').get(name).id;
    db.prepare('UPDATE warehouse_items SET category_id = NULL WHERE category_id = ?').run(id);
    db.prepare('DELETE FROM warehouse_categories WHERE id = ?').run(id);
  }
  for (const name of want.filter((n) => !have.includes(n))) db.prepare('INSERT INTO warehouse_categories (name) VALUES (?)').run(name);
}

const SETTING_KEYS = ['plAuto', 'plEvery', 'plNotes', 'stockNotes', 'plLast', 'docArticles'];
// Артикулы в заказ-наряде: показывать всегда, только в отчёте или нигде.
const DOC_ARTICLES = ['all', 'report', 'none'];
function checkDate(v) {
  const d = new Date(`${v}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) {
    throw new ApiError(400, 'Укажите дату в формате ГГГГ-ММ-ДД');
  }
}
function saveSingle(op, force) {
  const { key, value, old } = op;
  const check = (now) => {
    if (!force && canon(now) !== old) throw conflict(key, 0);
  };
  if (key === 'whCats') {
    // Порядок в браузере может быть своим, поэтому сверяем только состав списка, а
    // переименования определяем по тому порядку, который видел человек.
    const prev = parse(old, []);
    const sorted = (list) => canon([...list].sort());
    if (!Array.isArray(prev) || (!force && sorted(whCats()) !== sorted(prev))) throw conflict(key, 0);
    saveWhCats(value, prev);
  } else if (key === 'suppliers' || key === 'workers') {
    const now = getKv(key, null);
    if (now !== null) check(now);
    const list = (Array.isArray(value) ? value : []).map((x) => ({ name: trimStr(x?.name), color: str(x?.color) })).filter((x) => x.name);
    setKv(key, list);
  } else if (key === 'settings') {
    // Настройки меняются по одной; время последней проверки — без сверки.
    const now = getKv('settings', {});
    for (const [f, v] of Object.entries(value || {})) {
      if (f === 'hostingEnd') {
        checkDate(str(v));
        db.prepare(
          "INSERT INTO app_settings (key, value) VALUES ('hosting_end', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
        ).run(str(v));
      } else if (f === 'docArticles') {
        if (!DOC_ARTICLES.includes(v)) throw new ApiError(400, 'Неизвестный режим артикулов');
        now[f] = v;
      } else if (SETTING_KEYS.includes(f)) now[f] = v;
    }
    setKv('settings', now);
  } else if (key === 'qstat') {
    const now = getKv('qstat', null) || {};
    for (const [id, v] of Object.entries(value || {})) {
      if (v === null) delete now[id];
      else now[id] = v;
    }
    setKv('qstat', now);
  } else if (key === 'plSeen') {
    for (const [k, v] of Object.entries(value || {})) {
      if (v) db.prepare('INSERT OR IGNORE INTO warehouse_pl_consumed (pl_key) VALUES (?)').run(String(k));
      else db.prepare('DELETE FROM warehouse_pl_consumed WHERE pl_key = ?').run(String(k));
    }
  } else throw new ApiError(400, 'Неизвестная настройка');
}

const LOG_MAX = 500;
const readLog = () =>
  db.prepare(`SELECT id, at, data FROM v2_stock_log ORDER BY at DESC, rowid DESC LIMIT ${LOG_MAX}`).all().map((r) => ({ ...parse(r.data, {}), id: r.id, at: r.at }));

// ---------- Чтение и запись ----------
const bootId = crypto.randomUUID().slice(0, 8);
let revision = 1;
const rev = () => `${bootId}.${revision}`;

function readState() {
  db.exec('BEGIN');
  try {
    const items = {};
    for (const k of ORDER) items[k] = KINDS[k].all();
    const out = { rev: rev(), items, singles: singles(), log: readLog() };
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function touchedState(touched) {
  return {
    items: touched.items.map(([k, id]) => [k, id, KINDS[k].get(id)]),
    singles: touched.singles ? singles() : null,
  };
}

function applyOp(op, ops, force) {
  const kind = KINDS[op.k];
  const now = kind.get(op.id);
  if (op.del) {
    if (!now) return;
    if (!force) for (const f of kind.fields) if (canon(now[f]) !== canon(op.old?.[f])) throw conflict(op.k, op.id);
    kind.remove(op.id, op, ops);
    return;
  }
  const set = Object.fromEntries(Object.entries(op.set || {}).filter(([f]) => kind.fields.includes(f)));
  if (op.add) {
    if (now) throw conflict(op.k, op.id);
    kind.create(op.id, set);
    return;
  }
  if (!now) throw conflict(op.k, op.id);
  // Поле уже равно тому, что просят записать, — спорить не о чем (например,
  // позиции переехали вместе с переименованной категорией).
  if (!force) {
    for (const f of Object.keys(set)) {
      if (canon(now[f]) !== op.old?.[f] && canon(now[f]) !== canon(set[f])) throw conflict(op.k, op.id);
    }
  }
  // Не трогаем то, что не изменилось: в базе остаётся ровно то, что записала старая версия.
  const fresh = Object.fromEntries(Object.entries(set).filter(([f, v]) => canon(now[f]) !== canon(v)));
  if (Object.keys(fresh).length) kind.update(op.id, fresh);
}

function save(body) {
  const batchId = str(body.id);
  if (!/^[\w-]{8,60}$/.test(batchId) || !Array.isArray(body.ops)) throw new ApiError(400, 'Неверный запрос');
  const done = db.prepare('SELECT touched FROM v2_batches WHERE id = ?').get(batchId);
  if (done) return { rev: rev(), ...touchedState(parse(done.touched, { items: [] })) };

  const ops = body.ops;
  for (const op of ops) {
    if (!Object.hasOwn(KINDS, op?.k) || !Number.isSafeInteger(op.id) || op.id <= 0) throw new ApiError(400, 'Неверный запрос');
  }
  const single = Array.isArray(body.singles) ? body.singles : [];
  const log = Array.isArray(body.log) ? body.log : [];
  const force = body.force === true;
  const rank = (op) => ORDER.indexOf(op.k);

  db.exec('BEGIN IMMEDIATE');
  try {
    // Категории склада — раньше позиций, которые на них ссылаются.
    for (const s of single.filter((x) => x.key === 'whCats')) saveSingle(s, force);
    for (const op of ops.filter((o) => !o.del).sort((a, b) => rank(a) - rank(b))) applyOp(op, ops, force);
    for (const op of ops.filter((o) => o.del).sort((a, b) => rank(b) - rank(a))) applyOp(op, ops, force);
    for (const s of single.filter((x) => x.key !== 'whCats')) saveSingle(s, force);
    for (const m of log) {
      const { id, at, ...data } = m || {};
      if (!id) continue;
      db.prepare('INSERT OR IGNORE INTO v2_stock_log (id, at, data) VALUES (?, ?, ?)').run(str(id).slice(0, 60), num(at), JSON.stringify(data));
    }
    const touched = { items: ops.map((o) => [o.k, o.id]), singles: single.length > 0 };
    db.prepare('INSERT INTO v2_batches (id, touched) VALUES (?, ?)').run(batchId, JSON.stringify(touched));
    const result = touchedState(touched);
    db.exec('COMMIT');
    changed();
    return { rev: rev(), ...result };
  } catch (err) {
    db.exec('ROLLBACK');
    if (/FOREIGN KEY|UNIQUE constraint/i.test(err.message || '')) throw conflict('', 0);
    throw err;
  }
}

// Номера новых записей выдаёт сервер: они не пересекутся ни с другим окном, ни со
// старой версией (её счётчики сдвигаются вперёд).
const ID_TABLES = [
  'clients', 'appointments', 'repair_records', 'queue_entries', 'consumable_sections', 'consumable_categories',
  'consumables', 'part_kits', 'to_articles', 'staff_notes', 'warehouse_items',
];
function reserveIds(count) {
  const n = Math.min(200, Math.max(1, Math.floor(num(count)) || 1));
  db.exec('BEGIN IMMEDIATE');
  try {
    let top = getKv('last_id', 0);
    const seq = new Map(db.prepare('SELECT name, seq FROM sqlite_sequence').all().map((r) => [r.name, r.seq]));
    for (const t of ID_TABLES) {
      top = Math.max(top, seq.get(t) || 0, db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM ${t}`).get().m);
    }
    top = Math.max(top, db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM v2_archive').get().m);
    const last = top + n;
    for (const t of ID_TABLES) {
      if (seq.has(t)) db.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(last, t);
      else db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(t, last);
    }
    setKv('last_id', last);
    db.exec('COMMIT');
    return { from: top + 1, to: last };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ---------- Обновление без перезагрузки ----------
const listeners = new Set();
function changed() {
  revision++;
  for (const res of listeners) res.write(`event: rev\ndata: ${rev()}\n\n`);
}
setInterval(() => {
  for (const res of listeners) res.write(': ping\n\n');
}, 25_000).unref();

// Любое сохранение — из старой версии, из кабинета клиента — сообщаем открытым окнам.
const QUIET = /^\/api\/(new\/|login$|logout$|client-login$|client-logout$)/;
export function track(req, res, pathname) {
  if (req.method === 'GET' || !pathname.startsWith('/api/') || QUIET.test(pathname)) return;
  res.on('finish', () => {
    if (res.statusCode < 400) changed();
  });
}

function openEvents(req, res, token) {
  res.tokenHash = tokenHash(token);
  res.accountId = accountId(token);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no', // nginx не должен придерживать события
  });
  res.write(`retry: 3000\nevent: rev\ndata: ${rev()}\n\nevent: prefs\ndata: ${readPrefs(res.accountId).ver}\n\n`);
  listeners.add(res);
  const close = () => listeners.delete(res);
  req.on('close', close);
  res.on('error', close);
}

// ---------- Фото ----------
const PHOTO_MAX_BYTES = 8 * 1024 * 1024;
const IMAGE_URL = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/;

function savePhoto(id, dataUrl) {
  if (!PHOTO_ID.test(id) || /^[nr]\d+$/.test(id)) throw new ApiError(400, 'Неверный номер фото');
  const m = IMAGE_URL.exec(str(dataUrl));
  if (!m) throw new ApiError(400, 'Неподдерживаемый формат изображения');
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > PHOTO_MAX_BYTES) throw new ApiError(400, 'Фото слишком большое');
  // Загрузили, но так и не сохранили: через сутки такие фото убираем.
  const used = new Set([...allExtra('cons').values()].flatMap((x) => x.photos || []));
  for (const r of db.prepare(`SELECT id FROM v2_photos WHERE created_at < datetime('now', '-1 day')`).all()) {
    if (!used.has(r.id)) db.prepare('DELETE FROM v2_photos WHERE id = ?').run(r.id);
  }
  db.prepare('INSERT OR IGNORE INTO v2_photos (id, mime, data) VALUES (?, ?, ?)').run(id, m[1], buf);
}

function readPhoto(id) {
  if (/^n\d+$/.test(id)) {
    const r = db.prepare('SELECT mime, data FROM staff_note_photos WHERE id = ?').get(Number(id.slice(1)));
    return r ? { mime: r.mime, data: Buffer.from(r.data) } : null;
  }
  if (/^r\d+$/.test(id)) {
    const m = IMAGE_URL.exec(str(db.prepare('SELECT photo FROM client_requests WHERE id = ?').get(Number(id.slice(1)))?.photo));
    return m ? { mime: m[1], data: Buffer.from(m[2], 'base64') } : null;
  }
  const r = db.prepare('SELECT mime, data FROM v2_photos WHERE id = ?').get(id);
  return r ? { mime: r.mime, data: Buffer.from(r.data) } : null;
}

// ---------- Маршруты (вызываются после проверки входа владельца) ----------
// Возвращает true, если запрос обработан.
export async function handle(req, res, pathname, { readBody, sendJSON, accounts }) {
  if (!pathname.startsWith('/api/new/')) return false;
  try {
    if (pathname === '/api/new/state' && req.method === 'GET') {
      sendBig(req, res, readState());
    } else if (pathname === '/api/new/events' && req.method === 'GET') {
      openEvents(req, res, accounts.token);
    } else if (pathname === '/api/new/save' && req.method === 'POST') {
      sendJSON(res, 200, save(await readBody(req)));
    } else if (pathname === '/api/new/ids' && req.method === 'POST') {
      sendJSON(res, 200, reserveIds((await readBody(req)).count));
    } else if (pathname === '/api/new/prefs' && req.method === 'GET') {
      sendJSON(res, 200, readPrefs(accountId(accounts.token)));
    } else if (pathname === '/api/new/prefs' && req.method === 'PUT') {
      const body = await readBody(req);
      sendJSON(res, 200, savePrefs(accountId(accounts.token), body || {}));
    } else if (pathname === '/api/new/accounts' || pathname.startsWith('/api/new/accounts/')) {
      await handleAccounts(req, res, pathname, { readBody, sendJSON, accounts });
    } else if (pathname.startsWith('/api/new/photos/')) {
      const id = pathname.slice('/api/new/photos/'.length);
      if (req.method === 'PUT') {
        savePhoto(id, (await readBody(req)).data);
        sendJSON(res, 200, { ok: true });
      } else if (req.method === 'GET') {
        const p = PHOTO_ID.test(id) || /^[nr]\d+$/.test(id) ? readPhoto(id) : null;
        if (!p) return sendJSON(res, 404, { error: 'Фото не найдено' }), true;
        res.writeHead(200, {
          'Content-Type': p.mime,
          'Content-Length': p.data.length,
          'Cache-Control': 'private, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(p.data);
      } else sendJSON(res, 404, { error: 'Не найдено' });
    } else sendJSON(res, 404, { error: 'Не найдено' });
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    sendJSON(res, err.status, { error: err.message, ...err.extra });
  }
  return true;
}

function sendBig(req, res, data) {
  const body = Buffer.from(JSON.stringify(data));
  const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const out = gzip ? zlib.gzipSync(body, { level: 4 }) : body;
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': out.length,
    'Cache-Control': 'no-store',
    ...(gzip ? { 'Content-Encoding': 'gzip' } : {}),
  });
  res.end(out);
}

// Значки марок весят больше 2 МБ: отдаём сжатыми, а браузер хранит их у себя.
// При замене файла меняется ?v= в new.html.
let logos = null;
export function serveLogos(req, res, pathname, publicDir) {
  if (pathname !== '/car-logos.js' || req.method !== 'GET') return false;
  try {
    if (!logos) {
      const raw = fs.readFileSync(path.join(publicDir, 'car-logos.js'));
      logos = { raw, gz: zlib.gzipSync(raw) };
    }
  } catch {
    return false;
  }
  const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const out = gzip ? logos.gz : logos.raw;
  res.writeHead(200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Content-Length': out.length,
    'Cache-Control': 'public, max-age=31536000, immutable',
    Vary: 'Accept-Encoding',
    ...(gzip ? { 'Content-Encoding': 'gzip' } : {}),
  });
  res.end(out);
  return true;
}
