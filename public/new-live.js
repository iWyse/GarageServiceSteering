/* Связь новой версии с сервером.
   S — данные на экране (см. new.html), base — что лежит на сервере. После каждого действия сравниваем
   их и отправляем только изменённые поля вместе с прежними значениями: чужие правки не затираются.
   Данные клиентов в браузере не сохраняются. */
const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const Live = (() => {
  const FIELDS = {
    clients: ['name', 'phone', 'car_make', 'car_model', 'plate', 'tag', 'vin', 'notes'],
    appointments: ['client_id', 'walkin_name', 'walkin_phone', 'walkin_car', 'walkin_split', 'vin', 'date', 'time', 'service', 'status', 'notes'],
    repairs: ['client_id', 'title', 'date', 'parts_eta', 'notes', 'mileage', 'master', 'advance', 'in_report', 'report_hidden', 'works', 'parts', 'job', 'stock_use'],
    queue: ['name', 'phone', 'car_make', 'car_model', 'plate', 'tag', 'title', 'date', 'parts_eta', 'notes', 'vin', 'mileage', 'advance', 'works', 'parts', 'job'],
    warehouse: ['name', 'brand', 'article', 'qty', 'price', 'cat', 'fits', 'loc', 'note', 'is_new', 'plKey'],
    to: ['car_make', 'car_model', 'tag', 'oil_spec', 'oil_volume', 'oil_article', 'oil_filter_brand', 'oil_filter_article', 'air_filter_brand', 'air_filter_article', 'cabin_filter_brand', 'cabin_filter_article', 'extra_items', 'notes'],
    kits: ['name', 'parts', 'works'],
    notes: ['text', 'tag', 'photos', 'autoText', 'stockItem'],
    requests: ['is_read'],
  };
  const PLAIN = Object.keys(FIELDS);
  const ALL = [...PLAIN, 'archive', 'cs', 'cc', 'ci'];
  const ENTER = '/'; // без входа сервер отдаёт здесь страницу входа
  const ORPHAN = 0; // раздел/категория «Без раздела» — только на экране, в базе её нет

  /* должна совпадать с canon в new-api.js */
  function canon(v) {
    if (v === undefined || v === null) return 'null';
    if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
    if (typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
    return JSON.stringify(v);
  }
  const pick = (o, fields) => Object.fromEntries(fields.map((f) => [f, o[f]]));
  const num = (r) => Number(String(r || '').split('.')[1]) || 0;
  const boot = (r) => String(r || '').split('.')[0];

  let ready = false;
  let base = null; // kind -> Map(id -> {поле: canon})
  let baseS = {}; // одиночные значения: canon
  let logSeen = new Set();
  let known = ''; // версия данных на экране
  let latest = ''; // последняя версия, о которой сообщил сервер
  let batch = null; // что сейчас отправляется
  let timer = 0;
  let asking = false; // открыт вопрос о несохранённых данных
  let loading = null;
  let lost = false; // не удалось получить свежие данные
  let autoRun = false; // изменения автопроверки, а не человека

  /* ---------- запросы ---------- */
  class HttpError extends Error {
    constructor(status, data) {
      super(data?.error || `Ошибка сервера (${status})`);
      this.status = status;
      this.data = data || {};
    }
  }
  // wait — сколько ждать ответа (мс); без него запрос ждёт сколько угодно.
  async function api(method, url, body, wait) {
    const stop = wait ? new AbortController() : null;
    const timer = stop && setTimeout(() => stop.abort(), wait);
    try {
      return await call(method, url, body, stop);
    } finally {
      clearTimeout(timer);
    }
  }
  async function call(method, url, body, stop) {
    const res = await fetch(url, {
      method,
      signal: stop ? stop.signal : undefined,
      credentials: 'same-origin',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new HttpError(res.status, data);
    return data;
  }

  /* ---------- экран -> записи ---------- */
  function flat() {
    const out = {};
    for (const k of PLAIN) out[k] = new Map(S[k].map((o) => [o.id, pick(o, FIELDS[k])]));
    out.archive = new Map(S.queueArchive.map(({ id, ...doc }) => [id, { doc }]));
    out.cs = new Map();
    out.cc = new Map();
    out.ci = new Map();
    for (const s of S.cons) {
      if (s.id !== ORPHAN) out.cs.set(s.id, { name: s.name });
      for (const c of s.cats) {
        if (c.id !== ORPHAN) out.cc.set(c.id, { name: c.name, section: s.id || null });
        for (const i of c.items) out.ci.set(i.id, { name: i.name, article: i.article, category: c.id || null, photos: i.photos || [] });
      }
    }
    return out;
  }
  const toCanon = (rec) => Object.fromEntries(Object.entries(rec).map(([f, v]) => [f, canon(v)]));
  const singlesNow = () => ({
    whCats: canon(S.whCats),
    suppliers: canon(S.suppliers),
    workers: canon(S.workers),
    settings: toCanon(S.settings || {}),
    qstat: toCanon(S.qstat || {}),
    plSeen: toCanon(S.plSeen || {}),
  });
  function remember() {
    const now = flat();
    base = {};
    for (const k of ALL) base[k] = new Map([...now[k]].map(([id, rec]) => [id, toCanon(rec)]));
    baseS = singlesNow();
    logSeen = new Set(S.stockLog.map((m) => m.id));
  }

  /* ---------- записи сервера -> экран (объекты остаются теми же: на них смотрят открытые окна) ---------- */
  function put(obj, rec) {
    for (const k of Object.keys(obj)) if (!(k in rec)) delete obj[k];
    return Object.assign(obj, rec);
  }
  const mergeList = (list, recs) => {
    const have = new Map(list.map((o) => [o.id, o]));
    return recs.map((r) => put(have.get(r.id) || {}, r));
  };
  function buildCons({ cs, cc, ci }) {
    const oldS = new Map(S.cons.map((s) => [s.id, s]));
    const oldC = new Map(S.cons.flatMap((s) => s.cats).map((c) => [c.id, c]));
    const oldI = new Map(S.cons.flatMap((s) => s.cats).flatMap((c) => c.items).map((i) => [i.id, i]));
    const byName = (a, b) => a.name.localeCompare(b.name, 'ru');
    const cats = new Map();
    const secs = new Map();
    const sec = (id, name) => secs.get(id) || secs.set(id, Object.assign(oldS.get(id) || {}, { id, name, cats: [] })).get(id);
    for (const s of [...cs].sort(byName)) sec(s.id, s.name);
    const known = new Set(cs.map((s) => s.id));
    for (const c of [...cc].sort(byName)) {
      const cat = Object.assign(oldC.get(c.id) || {}, { id: c.id, name: c.name, items: [] });
      cats.set(c.id, cat);
      (known.has(c.section) ? secs.get(c.section) : sec(ORPHAN, 'Без раздела')).cats.push(cat);
    }
    for (const i of [...ci].sort(byName)) {
      let cat = cats.get(i.category);
      if (!cat) {
        cat = cats.get(ORPHAN);
        if (!cat) {
          cat = Object.assign(oldC.get(ORPHAN) || {}, { id: ORPHAN, name: 'Без категории', items: [] });
          cats.set(ORPHAN, cat);
          sec(ORPHAN, 'Без раздела').cats.push(cat);
        }
      }
      cat.items.push(put(oldI.get(i.id) || {}, { id: i.id, name: i.name, article: i.article, photos: i.photos }));
    }
    return [...secs.values()];
  }
  function applySingles(x) {
    S.whCats = x.whCats;
    if (x.suppliers) S.suppliers = x.suppliers;
    if (x.workers) S.workers = x.workers;
    S.settings = { ...(S.settings || {}), ...x.settings };
    S.qstat = x.qstat || undefined;
    S.plSeen = Object.fromEntries(x.plSeen.map((k) => [k, 1]));
  }
  function applyState(st) {
    for (const k of PLAIN) S[k] = mergeList(S[k], st.items[k]);
    S.queueArchive = mergeList(S.queueArchive, st.items.archive.map((a) => ({ ...a.doc, id: a.id })));
    S.cons = buildCons(st.items);
    S.stockLog = st.log;
    applySingles(st.singles);
    ensureSettings(); // недостающие настройки по умолчанию
    remember();
    known = st.rev;
    if (boot(latest) !== boot(known) || num(latest) < num(known)) latest = known;
  }

  /* ---------- что изменилось ---------- */
  function diff() {
    const now = flat();
    const ops = [];
    const sent = new Map();
    for (const k of ALL) {
      for (const [id, rec] of now[k]) {
        const was = base[k].get(id);
        const cur = toCanon(rec);
        if (!was) {
          ops.push({ k, id, add: true, set: rec });
          sent.set(`${k}:${id}`, cur);
          continue;
        }
        const set = {};
        const old = {};
        for (const f of Object.keys(cur)) {
          if (cur[f] === (was[f] ?? 'null')) continue;
          set[f] = rec[f] === undefined ? null : rec[f];
          old[f] = was[f] ?? 'null';
        }
        if (Object.keys(set).length) {
          ops.push({ k, id, set, old });
          sent.set(`${k}:${id}`, cur);
        }
      }
      for (const [id, was] of base[k]) {
        if (now[k].has(id)) continue;
        ops.push({ k, id, del: true, old: Object.fromEntries(Object.entries(was).map(([f, v]) => [f, JSON.parse(v)])) });
        sent.set(`${k}:${id}`, null);
      }
    }
    const cur = singlesNow();
    const singles = [];
    for (const key of ['whCats', 'suppliers', 'workers']) {
      if (cur[key] !== baseS[key]) singles.push({ key, value: JSON.parse(cur[key]), old: baseS[key] });
    }
    for (const key of ['settings', 'qstat', 'plSeen']) {
      const value = {};
      for (const f of new Set([...Object.keys(cur[key]), ...Object.keys(baseS[key])])) {
        if ((cur[key][f] ?? 'null') !== (baseS[key][f] ?? 'null')) value[f] = JSON.parse(cur[key][f] ?? 'null');
      }
      if (Object.keys(value).length) singles.push({ key, value });
    }
    const log = S.stockLog.filter((m) => !logSeen.has(m.id));
    return ops.length || singles.length || log.length ? { ops, singles, log, sent, sentS: cur } : null;
  }

  /* ---------- отправка ---------- */
  function save() {
    if (!ready || timer) return;
    const auto = autoRun;
    // Ждём конца действия: запись, списание и заметка уйдут одним запросом.
    timer = setTimeout(() => {
      timer = 0;
      flush(auto);
    }, 0);
    status();
  }
  function flush(auto = false) {
    if (!ready || batch || asking) return;
    const d = diff();
    if (!d) {
      status();
      return;
    }
    batch = { id: uid(), auto, ...d };
    send();
  }
  async function send() {
    const b = batch;
    status();
    try {
      const res = await api('POST', '/api/new/save', { id: b.id, ops: b.ops, singles: b.singles, log: b.log, force: !!b.force });
      if (batch !== b) return;
      batch = null;
      lost = false;
      accept(b, res);
      flush();
    } catch (err) {
      if (batch !== b) return;
      if (!(err instanceof HttpError) || [502, 503, 504].includes(err.status)) {
        // Нет связи: повторяем тот же запрос, сервер не сохранит его дважды.
        lost = true;
        status();
        setTimeout(() => batch === b && !asking && send(), 4000);
        return;
      }
      if (b.auto && err.status === 409) {
        batch = null;
        reload(true).catch(() => {});
        return;
      }
      ask(err);
    }
  }
  function accept(b, res) {
    let changed = false;
    const now = flat();
    let cons = false;
    for (const [k, id, rec] of res.items) {
      const sent = b.sent.get(`${k}:${id}`);
      const curRec = now[k].get(id);
      const same = curRec ? sent && canon(toCanon(curRec)) === canon(sent) : sent === null || !sent;
      if (!rec) {
        base[k].delete(id);
        // Сервер не стал создавать повтор автоматической заметки.
        if (curRec && same && k in FIELDS) {
          S[k] = S[k].filter((o) => o.id !== id);
          changed = true;
        }
        continue;
      }
      if (k === 'cs' || k === 'cc' || k === 'ci') {
        const { id: _id, ...fields } = rec;
        base[k].set(id, toCanon(fields));
        if (k === 'ci' && same) {
          const it = S.cons.flatMap((s) => s.cats).flatMap((c) => c.items).find((x) => x.id === id);
          if (it) Object.assign(it, { name: rec.name, article: rec.article, photos: rec.photos });
        }
        if (same && k !== 'ci') {
          const o = (k === 'cs' ? S.cons : S.cons.flatMap((s) => s.cats)).find((x) => x.id === id);
          if (o) o.name = rec.name;
        }
        cons = true;
        continue;
      }
      if (k === 'archive') {
        base[k].set(id, toCanon({ doc: rec.doc }));
        continue;
      }
      base[k].set(id, toCanon(pick(rec, FIELDS[k])));
      if (!same) continue;
      const obj = S[k].find((o) => o.id === id);
      if (obj && canon(obj) !== canon(rec)) {
        put(obj, rec);
        changed = true;
      }
    }
    if (cons) changed = true;
    b.log.forEach((m) => logSeen.add(m.id));
    if (b.singles.length) {
      const cur = singlesNow();
      for (const s of b.singles) {
        if (canon(cur[s.key]) === canon(b.sentS[s.key])) {
          if (s.key === 'suppliers' && res.singles.suppliers) S.suppliers = res.singles.suppliers;
          if (s.key === 'workers' && res.singles.workers) S.workers = res.singles.workers;
        }
        // Порядок категорий на экране не меняем: их список может быть открыт для правки.
        baseS[s.key] = ['suppliers', 'workers'].includes(s.key) ? canon(res.singles[s.key]) : b.sentS[s.key];
      }
      changed = true;
    }
    // Между нашими данными и этим сохранением никто другой ничего не менял.
    if (boot(res.rev) === boot(known) && num(res.rev) === num(known) + 1) known = res.rev;
    if (boot(latest) !== boot(res.rev) || num(latest) < num(res.rev)) latest = res.rev;
    if (changed && quiet()) render();
    status();
  }

  /* не сохранилось: данные с экрана не теряем, решает человек */
  function ask(err) {
    if (asking) return;
    asking = true;
    document.querySelectorAll('.toast').forEach((e) => e.remove()); // «Сохранено» здесь уже неправда
    const clash = err.status === 409;
    const gone = err.status === 401;
    const again = !(clash && batch.force);
    const text = clash
      ? again
        ? 'Пока вы вносили изменения, эту запись изменили в другом месте: на другом устройстве или в старой версии. Какой вариант оставить?'
        : 'Эту запись уже удалили в другом месте, сохранить её нельзя.'
      : gone
        ? 'Вход устарел. Откройте сайт в новой вкладке, войдите и нажмите «Повторить». Изменения пока только на этом экране.'
        : esc(err.message);
    const L = openLayer({
      title: clash ? 'Запись уже изменили' : 'Не сохранено',
      center: true,
      body: `<p style="margin:0">${text}</p>${gone ? '<p style="margin:0"><a class="lnk-url" href="/" target="_blank" rel="noopener">Открыть сайт в новой вкладке</a></p>' : ''}`,
      foot: `<button class="btn ghost" type="button" id="lvDrop">${clash ? 'Взять с сайта' : 'Отменить изменения'}</button><span class="grow"></span>${again ? `<button class="btn" type="button" id="lvKeep">${clash ? 'Сохранить мой' : 'Повторить'}</button>` : ''}`,
      onMount: (el) => {
        el.querySelector('#lvDrop').onclick = () => {
          asking = false;
          batch = null;
          closeAll();
          reload(true).then(
            () => toast('Показаны данные с сайта'),
            () => toast('Нет связи с сайтом', 1)
          );
        };
        const keep = el.querySelector('#lvKeep');
        if (keep) {
          keep.onclick = () => {
            asking = false;
            closeTop(true);
            if (clash) {
              batch.force = true;
              batch.id = uid();
              send();
            } else {
              // Собираем заново: за это время данные могли поправить.
              batch = null;
              flush();
            }
          };
        }
      },
    });
    // Закрыли крестиком или Esc — вопрос остаётся в статусе, откроется по нажатию.
    L.onClose = () => {
      if (asking) {
        asking = false;
        held = err;
        status();
      }
    };
    held = null;
    status();
  }
  let held = null;

  /* ---------- свежие данные ---------- */
  const typing = () => {
    const a = document.activeElement;
    return !!a && a !== document.body && !!a.closest('#view') && a.matches('input:not([type=checkbox]):not([type=search]),textarea,select');
  };
  let dragging = false;
  document.addEventListener('dragstart', () => (dragging = true), true);
  document.addEventListener('dragend', () => (dragging = false), true);
  document.addEventListener('drop', () => (dragging = false), true);
  const quiet = () => !stack.length && !sortDrag && !dragging && !picking() && !typing();
  const idle = () => ready && !batch && !timer && !asking && !held && quiet();

  function reload(force) {
    if (loading) return force ? loading.catch(() => {}).then(() => reload(true)) : loading;
    loading = (async () => {
      const st = await api('GET', '/api/new/state');
      if (!force && !(idle() && !diff())) return;
      held = null;
      applyState(st);
      lost = false;
      render();
      refreshLayers();
      status();
    })().finally(() => {
      loading = null;
    });
    return loading;
  }
  async function keepFresh() {
    if (!idle() || document.hidden || loading) return;
    if (iso(new Date()) !== TODAY) {
      location.reload();
      return;
    }
    if (latest === known && !lost) return;
    if (diff()) {
      flush();
      return;
    }
    try {
      await reload(false);
    } catch (err) {
      if (err.status === 401) location.replace(ENTER);
      else {
        lost = true;
        status();
      }
    }
  }
  function listen() {
    const es = new EventSource('/api/new/events');
    es.addEventListener('rev', (e) => {
      latest = e.data;
      lost = false;
      status();
      keepFresh();
    });
    es.addEventListener('prefs', (e) => {
      prefSeen = Number(e.data);
      checkPrefs();
    });
    es.onerror = () => {
      lost = true;
      status();
      // Сервер ответил отказом (например, вышли из аккаунта) — сам EventSource больше не подключится.
      if (es.readyState === 2) {
        setTimeout(() => api('GET', '/api/session').then((r) => (r.authenticated ? listen() : idle() && location.replace(ENTER)), listen), 5000);
      }
    };
  }

  /* ---------- состояние сохранения: видна только полоса о несохранённых изменениях ---------- */
  function status() {
    document.documentElement.dataset.sync = held || lost ? 'bad' : batch || timer ? 'busy' : 'ok';
    const bar = document.querySelector('.unsaved-bar');
    bar.hidden = !(held || (lost && batch));
    if (!bar.hidden) bar.textContent = held ? 'Изменения не сохранены. Нажмите, чтобы решить, что с ними делать' : 'Нет связи. Изменения сохранятся, когда она появится — не закрывайте страницу';
  }
  document.addEventListener('click', (e) => {
    if (!held || !e.target.closest('.unsaved-bar')) return;
    const err = held;
    held = null;
    ask(err);
  });
  // Звонок по ссылке страницу не закрывает — предупреждать о несохранённом не нужно
  let calling = 0;
  document.addEventListener('click', (e) => {
    if (e.target.closest?.('a[href^="tel:"]')) calling = Date.now();
  });
  window.addEventListener('beforeunload', (e) => {
    if (leaving || !ready || Date.now() - calling < 1000) return;
    if (batch || held || timer || diff()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  let leaving = false;

  /* ---------- номера новых записей: выдаёт сервер, запас на вкладку ---------- */
  const POOL = 'gur-new-ids';
  let pool = [];
  let filling = false;
  const addRange = (r) => {
    for (let i = r.from; i <= r.to; i++) pool.push(i);
  };
  async function fill() {
    if (filling || pool.length >= 20) return;
    filling = true;
    try {
      addRange(await api('POST', '/api/new/ids', { count: 40 }, 15000));
    } finally {
      filling = false;
    }
  }
  function nid() {
    if (!pool.length) {
      // Запас кончился раньше, чем пришёл новый (много записей сразу): ждём сервер.
      const x = new XMLHttpRequest();
      x.open('POST', '/api/new/ids', false);
      x.setRequestHeader('Content-Type', 'application/json');
      let ok = false;
      try {
        x.send('{"count":40}');
        ok = x.status === 200;
      } catch (_) {
        ok = false;
      }
      if (!ok) {
        toast('Нет связи с сайтом: новую запись пока не создать', 1);
        throw new Error('нет связи');
      }
      addRange(JSON.parse(x.responseText));
    }
    const id = pool.shift();
    fill().catch(() => {});
    return id;
  }
  try {
    pool = JSON.parse(sessionStorage.getItem(POOL)) || [];
    sessionStorage.removeItem(POOL);
  } catch (_) {
    pool = [];
  }
  window.addEventListener('pagehide', (e) => {
    if (e.persisted) return;
    try {
      sessionStorage.setItem(POOL, JSON.stringify(pool));
    } catch (_) {
      /* запас просто не сохранится */
    }
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) location.reload();
  });

  /* ---------- настройки интерфейса: у каждого аккаунта свои, одинаковые на всех его устройствах ----------
     В браузере лежит копия (gur-prefs), рядом — номер её аккаунта. Без номера это настройки устройства
     из прежних версий сайта: они достаются основному аккаунту (0). */
  const PREFS = '/api/new/prefs';
  const PREF_ACC = 'gur-prefs-acc';
  const PREF_DIRTY = 'gur-prefs-dirty'; // «аккаунт:версия», от которой сделана ещё не отправленная правка
  const PREF_OLD = 'gur-prefs-0'; // прежние настройки устройства, пока основной аккаунт здесь не вошёл
  const local = (key, value) => {
    try {
      if (value === undefined) return localStorage.getItem(key);
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch (_) {
      /* настройки всё равно есть на сервере */
    }
    return null;
  };
  let prefAcc = null; // чьи настройки на экране
  let prefVer = 0;
  let prefSeen = 0; // последняя версия, о которой сообщил сервер
  let prefTimer = 0;
  let prefBusy = false;
  let prefLoading = false;
  // В другой вкладке вошли в другой аккаунт: эта вкладка должна открыться заново.
  const otherAccount = () => idle() && !diff() && location.reload();

  async function loadPrefs(first) {
    if (prefLoading) return;
    prefLoading = true;
    try {
      const r = await api('GET', PREFS, undefined, 15000);
      if (prefTimer || prefBusy || (!first && !quiet())) return;
      if (prefAcc !== null && prefAcc !== r.account) {
        otherAccount();
        return;
      }
      const acc = String(r.account);
      const was = local(PREF_ACC);
      const saved = local(PREF_KEY);
      const mine = was === acc || (was === null && acc === '0');
      if (was === null && acc !== '0' && saved) local(PREF_OLD, saved);
      let next = r.data;
      let send = false;
      if (r.data) send = was === acc && local(PREF_DIRTY) === `${acc}:${r.ver}`;
      else send = mine || (acc === '0' && !!local(PREF_OLD));
      if (send) {
        const text = mine ? saved : local(PREF_OLD);
        try {
          next = JSON.parse(text);
        } catch (_) {
          next = r.data;
        }
      }
      prefs = cleanPrefs(next);
      send = send && canon(prefs) !== canon(cleanPrefs(r.data));
      prefAcc = r.account;
      prefVer = prefSeen = r.ver;
      local(PREF_KEY, JSON.stringify(prefs));
      local(PREF_ACC, acc);
      local(PREF_DIRTY, null);
      if (acc === '0') local(PREF_OLD, null);
      if (send) prefsChanged();
      applyPrefs();
      if (first) {
        if (!mine) ui.view = 'schedule';
      } else render();
    } finally {
      prefLoading = false;
    }
  }
  function prefsChanged() {
    if (prefAcc === null) return;
    if (!local(PREF_DIRTY)) local(PREF_DIRTY, `${prefAcc}:${prefVer}`);
    clearTimeout(prefTimer);
    prefTimer = setTimeout(pushPrefs, 500);
  }
  async function pushPrefs() {
    clearTimeout(prefTimer);
    prefTimer = 0;
    if (prefBusy) {
      prefTimer = setTimeout(pushPrefs, 300);
      return;
    }
    prefBusy = true;
    try {
      const r = await api('PUT', PREFS, { account: prefAcc, data: prefs });
      prefVer = prefSeen = r.ver;
      local(PREF_DIRTY, prefTimer ? `${prefAcc}:${prefVer}` : null);
    } catch (err) {
      if (err.status && err.status < 500) {
        local(PREF_DIRTY, null);
        if (err.status === 409) otherAccount();
        else if (err.status !== 401) toast(err.message, 1);
      } else if (!prefTimer) prefTimer = setTimeout(pushPrefs, 5000);
    } finally {
      prefBusy = false;
    }
  }
  function checkPrefs() {
    if (document.hidden || prefTimer || prefBusy || !quiet()) return;
    if (prefAcc === null || prefSeen !== prefVer) loadPrefs(false).catch(() => {});
  }
  window.addEventListener('pagehide', () => {
    if (!prefTimer || leaving) return;
    clearTimeout(prefTimer);
    prefTimer = 0;
    fetch(PREFS, { method: 'PUT', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: prefAcc, data: prefs }) }).catch(() => {});
  });

  /* ---------- запуск ---------- */
  async function start() {
    const note = document.querySelector('#view');
    note.innerHTML = '<div class="empty">Загружаем данные…</div>';
    // На телефоне запрос иногда теряется в пути и страница ждала бы его вечно:
    // ждём не дольше 30 секунд (на слабой сети база идёт долго — не обрываем её раньше) и пробуем ещё раз, до трёх попыток.
    for (let attempt = 1; ; attempt++) {
      try {
        const myPrefs = loadPrefs(true).catch((err) => {
          if (err.status === 401) throw err;
        });
        const [st] = await Promise.all([api('GET', '/api/new/state', undefined, 30000), myPrefs]);
        applyState(st);
        if (window.BOOT) BOOT.st = 'ok';
        break;
      } catch (err) {
        if (err.status === 401) {
          location.replace(ENTER);
          return;
        }
        if (window.BOOT) BOOT.st = `retry${attempt}`;
        if (attempt < 3 && !err.status) {
          note.innerHTML = '<div class="empty">Связь медленная, пробуем ещё раз…</div>';
          continue;
        }
        note.innerHTML = `<div class="empty">Не удалось загрузить данные: ${err.name === 'AbortError' ? 'сайт долго не отвечает' : err instanceof TypeError ? 'нет связи с сайтом, проверьте интернет' : esc(err.message)}.<br><br><button class="btn" type="button" onclick="location.reload()">Повторить</button></div>`;
        // связь появилась — пробуем снова сами
        window.addEventListener('online', () => location.reload(), { once: true });
        return;
      }
    }
    // Номера для новых записей подгружаются отдельно: запуск их не ждёт.
    fill().catch(() => {});
    ready = true;
    render();
    status();
    listen();
    setInterval(keepFresh, 1500);
    setInterval(checkPrefs, 1500);
    document.addEventListener('visibilitychange', () => !document.hidden && keepFresh());
    window.addEventListener('online', () => {
      if (batch && !asking) send();
    });
    loadChangelog();
    loadAccounts();
  }
  async function logout() {
    if (batch || held || diff()) {
      toast('Сначала дождитесь сохранения изменений', 1);
      return;
    }
    if (prefTimer) await pushPrefs();
    try {
      await api('POST', '/api/logout');
    } catch (_) {
      toast('Нет связи с сайтом, выйти не получилось', 1);
      return;
    }
    leaving = true;
    location.replace(ENTER);
  }

  /* ---------- аккаунты: видит и меняет только основной ---------- */
  let people = null;
  async function loadAccounts() {
    try {
      people = await api('GET', '/api/new/accounts');
    } catch (_) {
      people = null;
    }
    if (ui.view === 'settings' && quiet()) render();
  }
  function accountsHtml() {
    if (!people?.main) return '';
    const row = (phone, extra) => `<li><span class="num">${fmtPhone(phone)}</span>${extra}</li>`;
    return `<section class="panel set">
    <h2>Аккаунты</h2><p class="sub">У всех аккаунтов один и тот же доступ к сайту. Добавлять и удалять их может только основной.</p>
    <ul class="acc-list">${row(people.mainPhone, '<span class="sub">основной</span>')}${people.list.map((a) => row(a.phone, `<button type="button" class="mini" data-act="accDel" data-id="${a.id}" title="Удалить аккаунт" aria-label="Удалить аккаунт ${esc(a.phone)}">✕</button>`)).join('')}</ul>
    <button type="button" class="btn ghost" data-act="accAdd" style="align-self:flex-start">+ Аккаунт</button>
  </section>`;
  }
  function accountAdd() {
    openLayer({
      title: 'Новый аккаунт',
      center: true,
      body: `<form class="note-form" onsubmit="return false">${F('phone', 'Телефон', '', { filter: 'phone', ph: '+7' })}<label class="field">Пароль<input name="password" id="f-password" type="password" maxlength="200" autocomplete="new-password"><span class="hint">Лучше не короче 8 символов: короткий пароль легче подобрать</span></label></form>`,
      foot: '<span class="grow"></span><button class="btn" type="button" id="accSave">Добавить</button>',
      onMount: (el) => {
        const btn = el.querySelector('#accSave');
        btn.onclick = async () => {
          if (btn.disabled) return;
          btn.disabled = true;
          try {
            await api('POST', '/api/new/accounts', { phone: el.querySelector('#f-phone').value, password: el.querySelector('#f-password').value });
            if (el.isConnected) closeTop(true);
            toast('Аккаунт добавлен');
            loadAccounts();
          } catch (err) {
            toast(err instanceof HttpError ? err.message : 'Нет связи с сайтом', 1);
          } finally {
            btn.disabled = false;
          }
        };
      },
    });
  }
  function accountDel(id) {
    const a = people?.list.find((x) => x.id === Number(id));
    if (!a) return;
    confirmBox(`Удалить аккаунт ${esc(a.phone)}? Он сразу выйдет на всех устройствах.`, 'Удалить', async () => {
      try {
        await api('DELETE', `/api/new/accounts/${a.id}`);
        toast('Аккаунт удалён');
      } catch (err) {
        toast(err instanceof HttpError ? err.message : 'Нет связи с сайтом', 1);
      }
      loadAccounts();
    });
  }

  /* ---------- резервная копия: файл сохраняем, только если сервер его отдал ---------- */
  let copying = false;
  async function backup() {
    if (copying) return;
    copying = true;
    toast('Готовим копию базы…');
    try {
      const res = await fetch('/api/backup', { cache: 'no-store' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(res.status === 401 ? 'Вход устарел. Войдите на сайт ещё раз' : data.error || 'Не удалось скачать копию базы');
      }
      const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '');
      downloadBlob(await res.blob(), name ? name[1] : 'autoservice-backup.db');
      toast('Копия базы скачана');
    } catch (err) {
      toast(err instanceof TypeError ? 'Нет связи с сайтом, копия не скачана' : err.message, 1);
    } finally {
      copying = false;
    }
  }

  /* ---------- история изменений: та же, что в старой версии ---------- */
  let releases = null;
  async function loadChangelog() {
    try {
      const list = await (await fetch('/changelog.json', { cache: 'no-store' })).json();
      releases = list.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
    } catch (_) {
      releases = [];
    }
    if (ui.view === 'version' && quiet()) render();
  }
  const GROUPS = [['added', 'Добавлено', '--st-done'], ['improved', 'Улучшено', '--st-planned'], ['fixed', 'Исправлено', '--accent'], ['removed', 'Удалено', '--st-cancelled']];
  function changelogHtml() {
    if (!releases) return '<div class="empty">Загружаем историю…</div>';
    if (!releases.length) return '<div class="empty">История изменений пока пуста.</div>';
    return releases
      .map(
        (r, i) => `<details class="panel release" ${i < 3 ? 'open' : ''}><summary><b>${esc(fullDate(r.date))}</b><span>${esc(r.title || '')}</span></summary><div class="release-b">${GROUPS.filter(([k]) => r[k]?.length)
          .map(([k, name, color]) => `<div><b style="color:var(${color})">${name}</b><ul>${r[k].map((t) => `<li>${esc(t)}</li>`).join('')}</ul></div>`)
          .join('')}</div></details>`
      )
      .join('');
  }

  /* ---------- Профит-Лига ---------- */
  /* как normalizeArticle в server.js: по этому ключу одна поставка не посчитается дважды */
  const plArticle = (s) => String(s || '').toUpperCase().replace(/[^A-ZА-Я0-9]/g, '');
  const PL_STATE = { delivered: 'ok', problem: 'bad', transit: 'transit' };
  let plBusy = false;
  async function plCheck(manual) {
    if (plBusy || !ready || (!manual && !idle())) return;
    plBusy = true;
    try {
      let byTag;
      try {
        byTag = await api('GET', '/api/profitliga/status');
      } catch (err) {
        if (manual) toast(err.message, 1);
        return;
      }
      if (!manual && !idle()) return;
      autoRun = !manual;
      const arrived = [];
      S.queue.forEach((o) => {
        const list = byTag[(o.tag || '').trim().toLowerCase()];
        if (!o.tag?.trim() || !list) return;
        const got = [];
        o.parts.forEach((p) => {
          const key = plArticle(p.article);
          const hit = p.name && key && list.find((x) => plArticle(x.article) === key);
          if (!hit) return;
          p.pl = PL_STATE[hit.category] || 'transit';
          if (!p.arrived) p.plKey = `${hit.order_id}:${key}`;
          if (p.pl === 'ok' && !p.received) {
            p.received = true;
            got.push(p.name);
          }
        });
        if (got.length) arrived.push({ o, got, add: arrivalSync(o) });
      });
      S.settings.plLast = Date.now();
      arrived.forEach(({ o, got, add }) => autoNote(`📦 Профит-Лига: пришли запчасти для ${carOf(o)} — ${got.join(', ')}${add.length ? `. На склад добавлено: ${qtyList(add)}` : ''}`));
      commit();
      const n = arrived.reduce((s, x) => s + x.got.length, 0);
      const add = arrived.flatMap((x) => x.add);
      if (n) toast(`Профит-Лига: пришло запчастей — ${n}${add.length ? ` · на склад добавлено: ${qtyList(add)}` : ''}`);
      else if (manual) toast(Object.keys(byTag).length ? 'Новых поступлений от Профит-Лиги нет' : 'Профит-Лига не ответила или ещё не подключена', !Object.keys(byTag).length);
    } finally {
      autoRun = false;
      plBusy = false;
    }
  }
  // Ждём, пока всё сохранится на сервере.
  async function settled() {
    flush();
    for (let i = 0; batch || timer || diff(); i++) {
      if (held || asking) throw new Error('Сначала решите, что делать с несохранёнными изменениями');
      if (i > 100) throw new Error('Нет связи с сайтом, попробуйте ещё раз');
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  function plImport() {
    openLayer({
      title: 'Загрузить из Профит-Лиги',
      center: true,
      body: `<label class="field">Пришло начиная с даты<input type="date" id="plSince" max="${TODAY}"><span class="hint">Если такой артикул уже есть на складе, увеличится его остаток. Остальное появится в категории «Новые запчасти». Удалённые, но не использованные запчасти тоже загрузятся</span></label>`,
      foot: '<span class="grow"></span><button class="btn" type="button" id="plGo">Загрузить</button>',
      onMount: (el) => {
        el.querySelector('#plGo').onclick = async (e) => {
          const since = el.querySelector('#plSince').value;
          if (!since) {
            toast('Выберите дату', 1);
            return;
          }
          if (batch || diff()) {
            toast('Сначала дождитесь сохранения изменений', 1);
            return;
          }
          const btn = e.currentTarget;
          btn.disabled = true;
          btn.textContent = 'Загружаем…';
          let done;
          sweepWhile(new Promise((r) => (done = r)));
          try {
            // Запчасти, которые удалили и не использовали, снова разрешаем загрузить (по свежим данным).
            await reload(true);
            const again = plForgotten();
            if (again.length) {
              again.forEach((key) => delete S.plSeen[key]);
              await settled();
            }
            const before = new Set(S.warehouse.map((w) => w.id));
            await api('POST', '/api/warehouse/import-profitliga', { since });
            await reload(true);
            const fresh = S.warehouse.filter((w) => w.plKey && !before.has(w.id));
            const added = [];
            let created = 0;
            fresh.forEach((w) => {
              const reason = `Профит-Лига, заказ ${String(w.plKey).split(':')[0]}`;
              const main = stockMatches(w.article, w.brand).find((x) => x !== w && !fresh.includes(x));
              if (main) {
                S.warehouse = S.warehouse.filter((x) => x !== w);
                S.plSeen[w.plKey] = 1;
                stockAdd(main, w.qty, `Приход: ${reason}`);
                added.push({ name: main.name, qty: w.qty });
              } else {
                logMove(w, w.qty, `Новая позиция: ${reason}`);
                created++;
              }
            });
            if (el.isConnected) closeTop(true);
            if (fresh.length) commit();
            toast(fresh.length ? [added.length ? `Пополнено: ${qtyList(added)}` : '', created ? `новых позиций: ${created}` : ''].filter(Boolean).join(' · ') : 'Новых пришедших позиций с Профит-Лиги нет');
          } catch (err) {
            btn.disabled = false;
            btn.textContent = 'Загрузить';
            toast(err.message, 1);
          } finally {
            done();
          }
        };
      },
    });
  }

  /* ---------- фото ---------- */
  const photoSrc = (id) => `/api/new/photos/${encodeURIComponent(id)}`;
  async function photoUpload(id, blob) {
    const data = await new Promise((ok, bad) => {
      const r = new FileReader();
      r.onload = () => ok(r.result);
      r.onerror = () => bad(r.error);
      r.readAsDataURL(blob);
    });
    await api('PUT', photoSrc(id), { data });
  }

  return {
    start, save, nid, logout, prefsChanged, backup, accountsHtml, accountAdd, accountDel, plCheck, plImport, photoSrc, photoUpload, changelogHtml, status, idle, reload, diff,
    get busy() { return !!(batch || timer); },
    get rev() { return known; },
  };
})();
