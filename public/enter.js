/* Вход владельца и клиента и кабинет клиента (enter.html).
   Сервер отдаёт эту страницу вместо рабочего интерфейса всем, кто не вошёл как владелец. */
(() => {
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const query = new URLSearchParams(location.search);

  /* элемент с текстом: данные вставляются только как текст, не как разметка */
  function el(tag, cls, ...children) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    e.append(...children.filter((c) => c !== null && c !== undefined && c !== ''));
    return e;
  }
  function icon(id) {
    const ns = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(ns, 'svg');
    const u = document.createElementNS(ns, 'use');
    u.setAttribute('href', `#${id}`);
    s.setAttribute('aria-hidden', 'true');
    s.append(u);
    return s;
  }
  let toastTimer = 0;
  function toast(text, bad) {
    const t = $('#toast');
    t.textContent = text;
    t.classList.toggle('bad', !!bad);
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), text.length > 60 ? 6000 : 3000);
  }

  class ApiError extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
  }
  async function api(method, path, body) {
    let res;
    try {
      res = await fetch(path, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (_) {
      throw new ApiError(0, 'Нет связи с сайтом. Проверьте интернет и попробуйте ещё раз');
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path.startsWith('/api/client/')) {
      location.replace('/enter.html?who=client&expired=1');
      throw new ApiError(401, 'Вход устарел');
    }
    if (!res.ok) throw new ApiError(res.status, data.error || 'Не получилось. Попробуйте ещё раз');
    return data;
  }
  /* пока форма отправляется, вторую такую же отправку не начинаем */
  function onSubmit(form, run) {
    const btn = $('[type=submit]', form);
    const err = $('.err', form);
    let busy = false;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      busy = true;
      btn.disabled = true;
      err.textContent = '';
      try {
        await run();
      } catch (x) {
        err.textContent = x.message;
      } finally {
        busy = false;
        btn.disabled = false;
      }
    });
  }

  /* ---------- правила ввода: те же, что на сайте ---------- */
  const TO_LAT = { А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', У: 'Y', Х: 'X' };
  const TO_CYR = Object.fromEntries(Object.entries(TO_LAT).map(([c, l]) => [l, c]));
  const MASK = {
    phone: (v) => (v.trimStart().startsWith('+') ? '+' : '') + v.replace(/\D/g, ''),
    vin: (v) => [...v.toUpperCase()].map((c) => TO_LAT[c] || c).filter((c) => /[A-Z0-9-]/.test(c)).join(''),
    car: (v) => v.replace(/[^a-zA-Z0-9\s-]/g, '').toUpperCase().replace(/\s+/g, ' ').replace(/^\s+/, ''),
    plate: (v) => {
      const want = 'LDDDLLDDD';
      let out = '';
      for (const ch of v.toUpperCase()) {
        if (out.length === want.length) break;
        const c = TO_CYR[ch] || ch;
        if (want[out.length] === 'D' ? /\d/.test(c) : TO_LAT[c]) out += c;
      }
      return out;
    },
  };
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (t.matches('textarea')) grow(t);
    const mask = MASK[t.dataset.mask];
    if (!mask || e.isComposing) return;
    const next = mask(t.value);
    if (next === t.value) return;
    const caret = mask(t.value.slice(0, t.selectionStart ?? t.value.length)).length;
    t.value = next;
    t.setSelectionRange(caret, caret);
  });
  function grow(t) {
    if (!t.offsetParent) return;
    t.style.height = 'auto';
    t.style.height = `${t.scrollHeight + 2}px`;
  }
  window.addEventListener('resize', () => $$('textarea').forEach(grow));

  /* ---------- вход ---------- */
  const fOwner = $('#fOwner');
  const fClient = $('#fClient');
  let by = 'vin';
  function setWho(who) {
    $$('[data-who]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.who === who)));
    fOwner.hidden = who !== 'owner';
    fClient.hidden = who !== 'client';
  }
  function setBy(method) {
    by = method;
    $$('[data-by]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.by === method)));
    $('#byVin').hidden = method !== 'vin';
    $('#byPhone').hidden = method !== 'phone';
    $('#cVin').required = method === 'vin';
    $('#cPhone').required = method === 'phone';
    askPassword(false);
    $('.err', fClient).textContent = '';
  }
  function askPassword(on) {
    $('#cPassBox').hidden = !on;
    $('#cPass').required = on;
    if (!on) $('#cPass').value = '';
  }
  $$('[data-who]').forEach((b) => b.addEventListener('click', () => setWho(b.dataset.who)));
  $$('[data-by]').forEach((b) => b.addEventListener('click', () => setBy(b.dataset.by)));
  /* исправили VIN или телефон — прежний пароль к ним не относится */
  [$('#cVin'), $('#cPhone')].forEach((i) =>
    i.addEventListener('input', () => {
      askPassword(false);
      $('.err', fClient).textContent = '';
    })
  );

  onSubmit(fOwner, async () => {
    await api('POST', '/api/login', { phone: $('#oPhone').value, password: $('#oPass').value });
    location.replace('/');
  });
  onSubmit(fClient, async () => {
    const res = await api('POST', '/api/client-login', {
      vin: by === 'vin' ? $('#cVin').value : '',
      phone: by === 'phone' ? $('#cPhone').value : '',
      // Скрытое поле мог заполнить браузер: такой пароль не отправляем.
      password: $('#cPassBox').hidden ? '' : $('#cPass').value,
    });
    if (res.needPassword) {
      askPassword(true);
      $('#cPass').focus();
      return;
    }
    fClient.reset();
    setBy('vin');
    await openCabinet();
  });
  function showLogin(who) {
    $('#cabinet').hidden = true;
    $('#login').hidden = false;
    $('#expired').hidden = !query.has('expired');
    setWho(who);
    setBy('vin');
  }

  /* ---------- кабинет ---------- */
  const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  const pad = (n) => String(n).padStart(2, '0');
  const fullDate = (d) => `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  const dayText = (s) => (s ? fullDate(new Date(`${s}T00:00:00`)) : '');
  const timeText = (s) => {
    const d = new Date(`${s.replace(' ', 'T')}Z`); // в базе время по UTC
    return `${fullDate(d)}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const amount = (n) => (Number(n) || 0).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
  const money = (a, b = a) => `${b > a ? `${amount(a)} – ${amount(b)}` : amount(a)} ₽`;
  const low = (it) => Number(it.price) || 0;
  const high = (it) => Math.max(low(it), Number(it.price_max) || 0);
  const isAlt = (it) => !!it.analogGroup && !it.analogSelected; // другой вариант запчасти: в сумму не входит
  const total = (items, f) => items.reduce((s, it) => (isAlt(it) ? s : s + f(it)), 0);
  const PLATE = /^([АВЕКМНОРСТУХ])(\d{3})([АВЕКМНОРСТУХ]{2})\s?(\d{2,3})$/;
  /* этот текст сервер пишет для владельца, клиенту показываем понятнее */
  const REG = 'Новый клиент зарегистрировался в кабинете';

  let profile = null;
  let isNew = false; // машины ещё нет в базе, и данные не отправлены
  let notice = '';
  let photo = '';
  const fCar = $('#fCar');
  const carFields = ['vin', 'name', 'phone', 'car_make', 'car_model', 'plate', 'notes'];
  const LABEL = { name: 'имя', phone: 'телефон', car_make: 'марка', car_model: 'модель', plate: 'гос. номер' };
  const carNow = () => Object.fromEntries(carFields.map((f) => [f, fCar.elements[f].value.trim()]));
  const carWas = () => Object.fromEntries(carFields.map((f) => [f, (f === 'vin' ? profile.vin : profile.car[f] || '').trim()]));
  const changedFields = () => {
    const now = carNow();
    const was = carWas();
    return carFields.filter((f) => now[f] !== was[f]);
  };

  async function load() {
    const [p, sent] = await Promise.all([api('GET', '/api/client/me'), api('GET', '/api/client/requests')]);
    profile = p;
    const registered = sent.some((r) => (r.message || '').startsWith(REG));
    isNew = !p.known && !registered;
    if (!p.known && registered && !notice) notice = 'Данные отправлены. Когда мы добавим машину в базу, здесь появится история ремонта.';
    drawRepairs(p.repairs);
    drawSent(sent);
  }

  function drawPlate(v) {
    const m = PLATE.exec(v);
    if (!m) return el('span', 'plate-raw', v);
    const p = el('span', 'plate', el('span', '', `${m[1]} ${m[2]} ${m[3]}`), el('span', 'rg', m[4]));
    p.setAttribute('role', 'img');
    p.setAttribute('aria-label', `Гос. номер ${v}`);
    return p;
  }
  function drawCar() {
    const c = profile.car;
    const box = $('#carView');
    const rows = el('dl', '');
    const row = (name, value, cls) => value && rows.append(el('dt', '', name), el('dd', cls, value));
    row('VIN', profile.vin, 'mono');
    row('Имя', c.name);
    row('Телефон', c.phone, 'num');
    row('Заметки', c.notes);
    const edit = el('button', 'btn ghost small', 'Изменить');
    edit.type = 'button';
    edit.id = 'carEdit';
    edit.addEventListener('click', () => editCar(true));
    const name = [c.car_make, c.car_model].filter(Boolean).join(' ') || 'Мой автомобиль';
    box.replaceChildren(
      ...[
        el('div', 'head', el('h2', 'car-name', name), edit),
        c.plate ? drawPlate(c.plate) : null,
        notice ? el('p', 'note', notice) : null,
        rows.children.length ? rows : null,
        c.admin_notes ? el('div', 'service', el('span', 'sub', 'Заметка сервиса'), el('p', '', c.admin_notes)) : null,
      ].filter(Boolean)
    );
    box.style.cssText = 'display:flex;flex-direction:column;gap:14px';
  }
  function editCar(on) {
    $('#carView').hidden = on;
    fCar.hidden = !on;
    if (!on) {
      drawCar();
      return;
    }
    const was = carWas();
    carFields.forEach((f) => (fCar.elements[f].value = was[f]));
    $('#carTitle').textContent = isNew ? 'Добавьте свою машину' : 'Изменить данные';
    $('#carHint').textContent = isNew ? 'Заполните поля со звёздочкой. Мы получим данные и добавим машину в базу.' : '';
    $('#carHint').hidden = !isNew;
    $('#carSave').textContent = isNew ? 'Отправить данные' : 'Сохранить';
    $('#carCancel').hidden = isNew;
    $$('.req', fCar).forEach((x) => (x.hidden = !isNew));
    $('#carErr').textContent = '';
    $('#vinNote').hidden = true;
    $$('textarea', fCar).forEach(grow);
    if (!isNew) fCar.elements.vin.focus({ preventScroll: true });
  }
  $('#carCancel').addEventListener('click', () => {
    editCar(false);
    $('#carEdit').focus();
  });
  fCar.addEventListener('input', () => {
    $('#vinNote').hidden = isNew || !fCar.elements.vin.value || fCar.elements.vin.value === profile.vin;
  });

  onSubmit(fCar, async () => {
    const now = carNow();
    if (isNew) {
      const empty = ['name', 'phone', 'car_make', 'car_model'].find((f) => !now[f]);
      if (empty) {
        fCar.elements[empty].focus();
        throw new Error(`Заполните поле «${LABEL[empty][0].toUpperCase()}${LABEL[empty].slice(1)}»`);
      }
    }
    const changed = changedFields();
    if (!changed.length && !isNew) {
      editCar(false);
      return;
    }
    const wasNew = isNew;
    const vinBefore = profile.vin;
    await api('PUT', '/api/client/car', now);
    notice = '';
    await load();
    // Данные, которые ведёт сервис, важнее присланных клиентом: честно говорим, что они не изменились.
    const kept = profile.vin === vinBefore ? changed.filter((f) => LABEL[f] && (profile.car[f] || '').trim() !== now[f]) : [];
    if (kept.length) {
      const list = kept.map((f) => LABEL[f]).join(', ');
      notice = `Эти данные заполняет сервис, они не изменились: ${list}. Если в них ошибка, напишите нам.`;
    }
    editCar(false);
    toast(wasNew ? 'Данные отправлены' : kept.length === changed.length ? 'Данные не изменились' : 'Сохранено', kept.length === changed.length && !wasNew);
  });

  function copyButton(text) {
    const b = el('button', 'copy', icon('i-copy'));
    b.type = 'button';
    b.title = 'Копировать артикул';
    b.setAttribute('aria-label', `Копировать артикул ${text}`);
    b.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(text);
        toast(`Скопировано: ${text}`);
      } catch (_) {
        toast('Не удалось скопировать. Выделите артикул вручную', true);
      }
    });
    return b;
  }
  function drawItems(title, items) {
    if (!items.length) return null;
    const list = el('ul', 'lines');
    items.forEach((it) => {
      const about = [it.brand, it.qty && it.qty !== 1 ? `${it.qty} шт` : ''].filter(Boolean).join(', ');
      const left = el('div', '', it.name);
      if (about) left.append(el('span', 'sub', about));
      if (it.article) left.append(el('span', 'sub', 'арт. ', el('span', 'art', it.article), copyButton(it.article)));
      if (isAlt(it)) left.append(el('span', 'sub', 'Другой вариант, в сумму не входит'));
      list.append(el('li', isAlt(it) ? 'alt' : '', left, el('span', 'num', money(low(it), high(it)))));
    });
    return el('div', 'block', el('h4', '', title), list);
  }
  const sumRow = (name, value, cls = '') => el('div', `sum ${cls}`, el('span', '', name), el('span', 'num', value));
  function drawRepairs(list) {
    const box = $('#reps');
    if (!list.length) {
      box.replaceChildren(el('p', 'card sub', 'Здесь появятся ремонты вашей машины.'));
      return;
    }
    box.replaceChildren(
      ...list.map((r, i) => {
        const w = [total(r.works, low), total(r.works, high)];
        const p = total(r.parts, low);
        const adv = Number(r.advance) || 0;
        const sum = money(Math.max(0, w[0] + p - adv), Math.max(0, w[1] + p - adv));
        const day = dayText(r.date) || 'Без даты';
        const under = [r.title ? day : '', r.mileage ? `пробег ${Number(r.mileage).toLocaleString('ru-RU')} км` : ''].filter(Boolean).join(' · ');
        const head = el('summary', '', el('div', '', el('h3', '', r.title || day), under ? el('span', 'sub', under) : null), el('span', 'num total', sum), icon('i-down'));
        const sums = el('div', 'sums');
        if (r.works.length) sums.append(sumRow('Работы', money(...w)));
        if (r.parts.length) sums.append(sumRow('Запчасти', money(p)));
        if (adv > 0) sums.append(sumRow('Аванс', `− ${money(adv)}`));
        sums.append(sumRow(adv > 0 ? 'Итого с учётом аванса' : 'Итого', sum, 'grand'));
        const body = el(
          'div',
          'rep-b',
          drawItems('Запчасти', r.parts),
          drawItems('Работы', r.works),
          r.parts_eta ? sumRow('Срок поставки запчастей', r.parts_eta) : null,
          sums,
          r.notes ? el('div', 'block', el('h4', '', 'Рекомендации'), el('p', 'text', r.notes)) : null
        );
        const d = el('details', 'rep', head, body);
        d.open = i === 0;
        return d;
      })
    );
  }

  /* ---------- заявки ---------- */
  const EXAMPLES = [
    'Например: когда будут готовы запчасти?',
    'Например: можно перенести запись на другой день?',
    'Например: сколько будет стоить замена масла?',
    'Например: подскажите статус моего ремонта',
    'Например: хочу уточнить итоговую сумму',
    'Например: можно приехать раньше записи?',
    'Например: нужна консультация по шуму в подвеске',
    'Например: вы работаете в субботу?',
  ];
  const IMAGE = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;
  function thumb(src) {
    const img = el('img');
    img.src = src;
    img.alt = '';
    const b = el('button', 'thumb', img);
    b.type = 'button';
    b.setAttribute('aria-label', 'Открыть фото');
    b.addEventListener('click', () => view(src));
    return b;
  }
  function view(src) {
    $('#viewer img').src = src;
    $('#viewer').showModal();
  }
  $('#viewerClose').addEventListener('click', () => $('#viewer').close());
  $('#viewer').addEventListener('click', (e) => e.target === e.currentTarget && e.currentTarget.close());

  function drawSent(list) {
    $('#sentBox').hidden = !list.length;
    $('#sent').replaceChildren(
      ...list.map((r) => {
        const text = (r.message || '').startsWith(REG) ? 'Вы отправили данные машины' : r.message;
        return el('li', '', el('time', '', timeText(r.created_at)), text ? el('p', 'text', text) : null, IMAGE.test(r.photo || '') ? thumb(r.photo) : null);
      })
    );
  }
  function setPhoto(data) {
    photo = data;
    $('#prev').hidden = $('#prevDel').hidden = !data;
    $('#pickBox').hidden = !!data;
    if (data) $('#prev img').src = data;
    else $('#prev img').removeAttribute('src');
    $('#pick').value = '';
  }
  $('#prev').addEventListener('click', () => view(photo));
  $('#prevDel').addEventListener('click', () => {
    setPhoto('');
    $('#pick').focus();
  });
  /* снимок с телефона уменьшаем: длинная сторона до 1280px */
  async function shrink(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const k = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * k));
      c.height = Math.max(1, Math.round(img.naturalHeight * k));
      const x = c.getContext('2d');
      x.fillStyle = '#fff';
      x.fillRect(0, 0, c.width, c.height);
      x.drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.82);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  let reading = null;
  $('#pick').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    reading = shrink(file).then(setPhoto, () => {
      $('#pick').value = '';
      toast('Не удалось открыть фото. Выберите другое', true);
    });
  });

  onSubmit($('#fMsg'), async () => {
    await reading;
    const message = $('#msg').value.trim();
    if (!message && !photo) throw new Error('Напишите сообщение или добавьте фото');
    // Исправил данные машины, но не нажал «Сохранить» — сохраняем вместе с заявкой.
    let carSaved = false;
    if (!fCar.hidden && changedFields().length) {
      try {
        await api('PUT', '/api/client/car', carNow());
        carSaved = true;
      } catch (x) {
        if (x.status === 401) throw x;
        // Заявка важнее: отправляем её, даже если данные машины не сохранились.
      }
    }
    await api('POST', '/api/client/requests', { message, photo: photo || null });
    $('#msg').value = '';
    grow($('#msg'));
    setPhoto('');
    toast('Заявка отправлена');
    try {
      await load();
      if (carSaved) editCar(false);
    } catch (_) {
      // Заявка уже отправлена, список обновится при следующем входе.
    }
  });

  /* ---------- разделы на телефоне, вход и выход ---------- */
  function setTab(id) {
    $$('main > section').forEach((s) => s.classList.toggle('on', s.id === id));
    $$('[data-tab]').forEach((b) => b.setAttribute('aria-current', String(b.dataset.tab === id)));
    $$('textarea').forEach(grow);
    scrollTo(0, 0);
  }
  $$('[data-tab]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));

  async function openCabinet() {
    notice = '';
    await load();
    $('#login').hidden = true;
    $('#cabinet').hidden = false;
    $('#msg').placeholder = EXAMPLES[Math.floor(Math.random() * EXAMPLES.length)];
    editCar(isNew);
    setTab('sCar');
  }
  $('#out').addEventListener('click', async () => {
    try {
      await api('POST', '/api/client-logout');
    } catch (x) {
      toast(x.message, true);
      return;
    }
    // Полная загрузка страницы: данные прежнего клиента не остаются в формах.
    location.replace('/enter.html?who=client');
  });
  // Вернулись кнопкой «Назад» — не показываем сохранённую браузером страницу.
  window.addEventListener('pageshow', (e) => e.persisted && location.reload());

  (async () => {
    try {
      const { authenticated } = await api('GET', '/api/client-session');
      if (authenticated) await openCabinet();
      else showLogin(query.get('who') === 'client' ? 'client' : 'owner');
    } catch (x) {
      if (x.status !== 401) $('#fail').hidden = false;
    }
  })();
})();
