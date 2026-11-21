'use strict';

const STATUS_RU = {
    new: 'новая',
    in_progress: 'в работе',
    done: 'выполнена',
    cancelled: 'отменена',
    needs_review: 'на разборе',
};

const STATUS_ACTION_RU = {
    new: 'В inbox',
    in_progress: 'В работу',
    needs_review: 'В ожидание',
    done: 'Завершить',
    cancelled: 'Отменить',
};

const OUTCOME_RU = {
    created: 'задача создана',
    executed: 'команда исполнена',
    needs_review: 'на разборе',
    failed: 'ошибка',
};

const TAB_IN_RU = { tasks: 'задачи', questions: 'вопросы', review: 'разбор', intake: 'приём', actions: 'действия', telemetry: 'телеметрия' };

// Доска — пять колонок по статусам. «Отменено» свёрнута при каждой загрузке страницы;
// состояние сворачивания не запоминается (спека T78, §2.6).
const BOARD_COLUMNS = [
    { status: 'new', title: 'Inbox' },
    { status: 'in_progress', title: 'В работе' },
    { status: 'needs_review', title: 'Ожидание' },
    { status: 'done', title: 'Готово' },
    { status: 'cancelled', title: 'Отменено' },
];

// На доске только корневые задачи; подзадачи живут в чек-листе внутри карточки.
const BOARD_LIMIT = 500;
// Тик таймера — нижняя граница опроса: чаще этого в сеть не ходим, фактический
// интервал по каждому хуку задаёт его ttlMs (не меньше POLL_FLOOR_MS).
const POLL_FLOOR_MS = 1000;
// Срок жизни снимка хука по умолчанию, если в конверте нет ttlMs.
const DEFAULT_HOOK_TTL_MS = 5000;
// Порог мобильной вёрстки; то же число задаёт одна media query в styles.css.
const MOBILE_BREAKPOINT = 768;

const PRIORITY_RU = { 1: 'низкий', 2: 'обычный', 3: 'высокий' };

const state = {
    token: localStorage.getItem('kouki.token') || '',
    // Кэш хуков: ключ = имя + канонический query (см. hookKey), значение { etag, data }.
    hookCache: new Map(),
    // ttl и время загрузки считаем по тому же ключу, что и кэш.
    hookTtl: new Map(),
    hookLoadedAt: new Map(),
    hookNoPoll: new Map(),
    // forceFetch — ручное «обновить»: обходит свежесть снимков.
    forceFetch: false,
    tab: 'tasks',
    telemetryHours: 24,
    tag: '',
    boardTab: 'new',
    boardTasks: [],
    cancelledCollapsed: true,
    openSubtasks: new Set(),
    subtasks: new Map(),
    drafts: {},
    subtaskErrors: {},
    dragging: false,
    dragId: null,
    dragAfter: false,
    editing: false,
    taskId: null,
    detailId: null,
    detailSig: null,
    audioUrls: new Map(),
    wakeQueue: [],
    wakeCurrent: null,
    wakeLastId: null,
    wakeBlobUrl: null,
    timer: null,
};

const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[ch]));

// Делегирование: event.target может быть текстовым узлом или заглушкой теста.
function closestOf(node, selector) {
    return node && typeof node.closest === 'function' ? node.closest(selector) : null;
}

// Мобильная вёрстка — до 768 px: одна колонка, вкладки, без перетаскивания.
function isBoardDesktop() {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
    return window.matchMedia(`(min-width: ${MOBILE_BREAKPOINT}px)`).matches;
}

// Подтверждение спрашиваем только в браузере; в песочнице теста его нет.
function confirmAction(message) {
    if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true;
    return window.confirm(message);
}

class AuthError extends Error {}

async function api(path, options = {}) {
    const headers = Object.assign({}, options.headers);
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    if (options.body) headers['Content-Type'] = 'application/json; charset=utf-8';

    const response = await fetch(path, Object.assign({}, options, { headers }));
    if (response.status === 401) throw new AuthError('неверный или отсутствующий токен');
    if (!response.ok) {
        let detail = '';
        try {
            const data = await response.json();
            detail = data.error || data.title || JSON.stringify(data);
        } catch { detail = await response.text(); }
        throw new Error(`${response.status}: ${detail}`);
    }
    return response.status === 204 ? null : response.json();
}

// Слой данных T144 П4: обзоры дашборд читает через хуки ядра, а параметризованные
// чтения и записи — через публичную поверхность хоста POST /api/command.
// Предметные HTTP-эндпоинты модулей здесь больше не используются: их данные
// приходят хуком (обзор) или командой (точечный запрос/запись).
async function command(name, args) {
    const payload = await api('/api/command', {
        method: 'POST',
        body: JSON.stringify({ command: name, args: args || {} }),
    });
    if (payload && payload.error) {
        throw new Error(String(payload.error));
    }
    return payload;
}

async function commandWithConfirm(name, args) {
    const payload = await api('/api/command?confirm=true', {
        method: 'POST',
        body: JSON.stringify({ command: name, args: args || {} }),
    });
    if (payload && payload.error) throw new Error(String(payload.error));
    return payload;
}

// Параметризованные чтения (команды) тоже опрашиваем не чаще DEFAULT_HOOK_TTL_MS:
// у команд нет ttlMs, поэтому срок жизни снимка задаём тем же дефолтом, что и у хука.
// Ключ включает имя и аргументы, поэтому `list_actions {taskId: X}` и `{limit: 100}` —
// разные снимки; мутации и «обновить» идут мимо кэша (state.forceFetch).
async function commandCached(name, args) {
    const suffix = JSON.stringify(args || {});
    const key = hookKey('command:' + name, suffix);
    const cached = state.hookCache.get(key);
    const loadedAt = state.hookLoadedAt.get(key) || 0;
    if (!state.forceFetch && cached && Date.now() - loadedAt < DEFAULT_HOOK_TTL_MS) return cached.data;
    const data = await command(name, args);
    state.hookCache.set(key, { etag: null, data: data });
    state.hookLoadedAt.set(key, Date.now());
    return data;
}

async function hook(name, query) {
    const params = new URLSearchParams();
    if (query) {
        Object.entries(query).forEach(([key, value]) => {
            if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
        });
    }
    const suffix = params.toString();
    const key = hookKey(name, suffix);

    const cached = state.hookCache.get(key);
    // Если опрос отключён (poll: false) и это не ручной force-запрос, отдаём кэш
    if (!state.forceFetch && state.hookNoPoll.get(name) && cached) return cached.data;

    const loadedAt = state.hookLoadedAt.get(key) || 0;
    const ttlMs = state.hookTtl.get(key) || DEFAULT_HOOK_TTL_MS;
    // Свежий снимок не перезапрашиваем: интервал опроса задаёт ttlMs головы конверта.
    if (!state.forceFetch && cached && Date.now() - loadedAt < ttlMs) return cached.data;

    const headers = {};
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    if (state.forceFetch) headers['Cache-Control'] = 'no-cache';
    // Условный GET: ядро отдаёт ETag по голове конверта (hook|version|mode|seq|cursor|hasMore),
    // повторный тик получает 304 и берёт прошлые данные того же ключа.
    if (cached && cached.etag && !state.forceFetch) headers['If-None-Match'] = cached.etag;

    let response;
    // Сначала опрашиваем презентер виджетов дашборда (T164 П4/П5)
    let widgetUrl = '/api/dashboard/widgets/' + encodeURIComponent(name);
    const widgetParams = new URLSearchParams(suffix);
    if (state.forceFetch) widgetParams.set('force', 'true');
    const widgetQuery = widgetParams.toString();
    if (widgetQuery) widgetUrl += '?' + widgetQuery;

    try {
        response = await fetch(widgetUrl, { headers });
        if (response.status === 404) {
            response = await fetch('/api/hooks/' + encodeURIComponent(name) + (suffix ? '?' + suffix : ''), { headers });
        }
    } catch {
        response = await fetch('/api/hooks/' + encodeURIComponent(name) + (suffix ? '?' + suffix : ''), { headers });
    }

    if (response.status === 304 && cached) {
        state.hookLoadedAt.set(key, Date.now());
        return cached.data;
    }
    if (response.status === 401) throw new AuthError('неверный или отсутствующий токен');
    if (!response.ok) {
        let detail = '';
        try { detail = JSON.stringify(await response.json()); } catch { detail = await response.text(); }
        throw new Error(`${response.status}: ${detail}`);
    }
    const envelope = await response.json();
    const data = envelope && envelope.data ? envelope.data : envelope;
    const etag = response.headers && typeof response.headers.get === 'function'
        ? response.headers.get('ETag')
        : null;
    state.hookCache.set(key, { etag: etag, data: data });
    state.hookLoadedAt.set(key, Date.now());
    const headTtl = envelope ? Number(envelope.ttlMs) : NaN;
    state.hookTtl.set(key, Number.isFinite(headTtl) && headTtl > 0
        ? Math.max(headTtl, POLL_FLOOR_MS)
        : DEFAULT_HOOK_TTL_MS);

    if (envelope && envelope.poll === false) {
        state.hookNoPoll.set(name, true);
    }
    return data;
}

function hookKey(name, suffix) {
    return suffix ? name + '?' + suffix : name;
}

// Мутации и ручные действия обновляют данные сразу, не дожидаясь ttl снимков:
// на время перезагрузки hook() игнорирует свежесть кэша (тот же путь, что «обновить»).
async function withFreshData(work) {
    const previous = state.forceFetch;
    state.forceFetch = true;
    try {
        return await work();
    } finally {
        state.forceFetch = previous;
    }
}

function showBanner(message) {
    const banner = $('banner');
    banner.textContent = message;
    banner.hidden = !message;
}

function setServerStatus(text, kind) {
    const node = $('server-status');
    node.textContent = text;
    node.className = 'brand-sub' + (kind ? ' is-' + kind : '');
}

function setCount(id, value) {
    const node = $(id);
    if (node) node.textContent = Number.isFinite(value) ? String(value) : '—';
}

function formatTime(iso) {
    if (!iso) return '—';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    const today = new Date().toDateString() === date.toDateString();
    return today
        ? date.toLocaleTimeString('ru-RU', { hour12: false })
        : date.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

// Уверенность в журнале — доля 0…1; старые записи могут прийти без score.
function formatScore(score) {
    if (score === null || score === undefined || score === '') return '—';
    const value = Number(score);
    return Number.isFinite(value) ? Math.round(value * 100) + '%' : '—';
}

// Blob-URL аудио живут, пока открыта карточка: при перерисовке и закрытии их надо
// отзывать, иначе браузер держит в памяти каждую прослушанную запись.
function releaseAudioUrls() {
    state.audioUrls.forEach((url) => URL.revokeObjectURL(url));
    state.audioUrls.clear();
}

async function playPhraseAudio(id) {
    const status = document.querySelector(`[data-audio-status="${id}"]`);
    const player = document.querySelector(`[data-audio-player="${id}"]`);
    const setStatus = (text) => { if (status) status.textContent = text; };
    const play = () => {
        if (!player) return;
        player.hidden = false;
        if (typeof player.play !== 'function') return;
        const started = player.play();
        if (started && typeof started.catch === 'function') started.catch(() => {});
    };

    // Повторное нажатие не качает запись заново: URL уже лежит в state.audioUrls.
    const cached = state.audioUrls.get(id);
    if (cached) {
        setStatus('');
        if (player && player.src !== cached) player.src = cached;
        play();
        return;
    }

    setStatus('загружаю…');

    try {
        const response = await fetch('/api/audio/' + encodeURIComponent(id), {
            headers: state.token ? { Authorization: 'Bearer ' + state.token } : {},
        });

        if (response.status === 401) throw new AuthError('неверный или отсутствующий токен');
        if (!response.ok) {
            setStatus('Не удалось загрузить запись.');
            return;
        }

        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        state.audioUrls.set(id, url);
        setStatus('');
        if (player) player.src = url;
        play();
    } catch (error) {
        // 401 не маскируем под «запись не загрузилась»: это тот же отказ доступа,
        // что и у остальных запросов дашборда.
        if (error instanceof AuthError) {
            setServerStatus('нет доступа', 'down');
            showBanner('Нужен bearer-токен: введите его справа и нажмите «сохранить».');
            return;
        }
        setStatus('Не удалось загрузить запись.');
    }
}

/* ---------- adaptive cards & виджеты дашборда (T164 П5) ---------- */

function evalTemplate(template, context) {
    if (!template || typeof template !== 'string') return template;
    return template.replace(/\$\{([^}]+)\}/g, (_, expr) => {
        expr = expr.trim();
        const ifMatch = expr.match(/^if\((.+),\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\)$/);
        if (ifMatch) {
            const condition = evalCondition(ifMatch[1], context);
            return condition ? ifMatch[2] : ifMatch[3];
        }
        const val = resolvePath(context, expr);
        return val !== undefined && val !== null ? String(val) : '';
    });
}

function resolvePath(obj, path) {
    if (!obj || !path) return undefined;
    const parts = path.split('.');
    let curr = obj;
    for (const part of parts) {
        if (curr == null) return undefined;
        curr = curr[part];
    }
    return curr;
}

function evalCondition(expr, context) {
    expr = expr.trim();
    if (expr.includes('==')) {
        const [left, right] = expr.split('==').map(s => s.trim());
        const leftVal = resolvePath(context, left);
        const rightVal = right === 'null' ? null : right.replace(/['"]/g, '');
        return leftVal == rightVal;
    }
    if (expr.includes('>')) {
        const [left, right] = expr.split('>').map(s => s.trim());
        const leftVal = Number(resolvePath(context, left) || 0);
        const rightVal = Number(right);
        return leftVal > rightVal;
    }
    return Boolean(resolvePath(context, expr));
}

function renderAdaptiveCard(card, data) {
    const container = document.createElement('div');
    container.className = 'ac-card';

    if (Array.isArray(card.body)) {
        renderElements(card.body, data, container);
    }

    if (Array.isArray(card.actions) && card.actions.length > 0) {
        const actionsDiv = document.createElement('div');
        actionsDiv.className = 'ac-actions';
        for (const action of card.actions) {
            const btn = renderAction(action, data);
            if (btn) actionsDiv.appendChild(btn);
        }
        container.appendChild(actionsDiv);
    }

    return container;
}

function renderElements(elements, data, parent) {
    for (const element of elements) {
        if (element.$when) {
            const condStr = element.$when.replace(/^\$\{/, '').replace(/\}$/, '');
            if (!evalCondition(condStr, data)) {
                continue;
            }
        }

        if (element.$data) {
            const path = element.$data.replace(/^\$\{/, '').replace(/\}$/, '');
            const items = resolvePath(data, path);
            if (Array.isArray(items)) {
                for (const item of items) {
                    if (Array.isArray(element.items)) {
                        const itemContainer = document.createElement('div');
                        itemContainer.className = 'ac-container-item' + (element.separator ? ' ac-separator' : '');
                        renderElements(element.items, item, itemContainer);
                        parent.appendChild(itemContainer);
                    }
                }
            }
            continue;
        }

        const rendered = renderElement(element, data);
        if (rendered) parent.appendChild(rendered);
    }
}

function renderElement(el, data) {
    switch (el.type) {
        case 'TextBlock': {
            const p = document.createElement('div');
            p.className = 'ac-textblock'
                + (el.weight === 'Bolder' ? ' bolder' : '')
                + (el.isSubtle ? ' subtle' : '')
                + (el.size ? ' size-' + el.size.toLowerCase() : '');
            let text = evalTemplate(el.text, data);
            text = text.replace(/\{\{DATE\(([^,]+),\s*[^)]+\)\}\}/g, (_, d) => {
                const val = evalTemplate(d, data);
                try { return new Date(val).toLocaleDateString('ru-RU'); } catch { return val; }
            });
            text = text.replace(/\{\{TIME\(([^)]+)\)\}\}/g, (_, d) => {
                const val = evalTemplate(d, data);
                try { return new Date(val).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }); } catch { return val; }
            });
            p.textContent = text;
            if (el.color) {
                const evaluatedColor = evalTemplate(el.color, data);
                p.classList.add('color-' + evaluatedColor.toLowerCase());
            }
            return p;
        }
        case 'ColumnSet': {
            const set = document.createElement('div');
            set.className = 'ac-columnset';
            if (Array.isArray(el.columns)) {
                for (const col of el.columns) {
                    const colDiv = document.createElement('div');
                    colDiv.className = 'ac-column' + (col.width === 'stretch' ? ' stretch' : ' auto');
                    if (Array.isArray(col.items)) {
                        renderElements(col.items, data, colDiv);
                    }
                    set.appendChild(colDiv);
                }
            }
            return set;
        }
        case 'FactSet': {
            const table = document.createElement('div');
            table.className = 'ac-factset';
            if (Array.isArray(el.facts)) {
                for (const fact of el.facts) {
                    const row = document.createElement('div');
                    row.className = 'ac-fact-row';
                    row.innerHTML = `<span class="ac-fact-title">${esc(evalTemplate(fact.title, data))}</span>`
                        + `<span class="ac-fact-value">${esc(evalTemplate(fact.value, data))}</span>`;
                    table.appendChild(row);
                }
            }
            return table;
        }
        case 'Container': {
            const cont = document.createElement('div');
            cont.className = 'ac-container' + (el.style ? ' style-' + el.style : '') + (el.separator ? ' ac-separator' : '');
            if (Array.isArray(el.items)) {
                renderElements(el.items, data, cont);
            }
            return cont;
        }
        case 'ActionSet': {
            const set = document.createElement('div');
            set.className = 'ac-actions';
            if (Array.isArray(el.actions)) {
                for (const act of el.actions) {
                    const btn = renderAction(act, data);
                    if (btn) set.appendChild(btn);
                }
            }
            return set;
        }
        default:
            return null;
    }
}

function renderAction(action, data) {
    if (action.type === 'Action.Execute') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn ac-action-btn';
        btn.textContent = action.title || action.verb || 'Выполнить';
        btn.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            await handleActionExecute(action.verb, action.data, data);
        });
        return btn;
    }
    if (action.type === 'Action.OpenUrl') {
        const a = document.createElement('a');
        a.className = 'btn ac-action-btn ac-action-link';
        a.textContent = action.title || 'Открыть';
        a.href = evalTemplate(action.url, data);
        return a;
    }
    return null;
}

async function handleActionExecute(verb, actionData, rootData) {
    const payload = {};
    if (actionData && typeof actionData === 'object') {
        for (const [k, v] of Object.entries(actionData)) {
            payload[k] = typeof v === 'string' ? evalTemplate(v, rootData) : v;
        }
    }
    try {
        await command(verb, payload);
        await reload({ force: true });
    } catch (err) {
        showBanner('Ошибка действия: ' + err.message);
    }
}

async function loadWidgetsDeck() {
    const container = $('widgets-deck');
    if (!container) return;

    try {
        const headers = {};
        if (state.token) headers.Authorization = 'Bearer ' + state.token;
        if (state.forceFetch) headers['Cache-Control'] = 'no-cache';
        const url = '/api/dashboard/widgets' + (state.forceFetch ? '?force=true' : '');
        const res = await fetch(url, { headers });
        if (!res.ok) return;

        const json = await res.json();
        const widgets = json.widgets || [];
        if (widgets.length === 0) {
            container.hidden = true;
            return;
        }

        container.hidden = false;
        container.innerHTML = '';
        for (const widget of widgets) {
            if (widget.card) {
                const cardEl = renderAdaptiveCard(widget.card, widget.data || {});
                const widgetWrapper = document.createElement('div');
                widgetWrapper.className = 'widget-item';
                widgetWrapper.dataset.widgetId = widget.id;

                const head = document.createElement('div');
                head.className = 'widget-head';
                head.innerHTML = `<span class="widget-title">${esc(widget.title)}</span>`
                    + `<button class="btn icon widget-refresh" data-widget-refresh="${esc(widget.id)}" title="Обновить виджет">↻</button>`;
                widgetWrapper.appendChild(head);
                widgetWrapper.appendChild(cardEl);
                container.appendChild(widgetWrapper);
            }
        }
    } catch {
        // Ошибки виджетов не ломают работу основных вкладок
    }
}

/* ---------- сводка ---------- */

async function refreshTally() {
    // journal.audit читается одним ключом (limit=100) и в сводке, и на вкладке «разбор»:
    // второй вызов берёт тот же снимок из кэша, список не обрезается дефолтом провайдера.
    // list_telemetry — команда (durable-сессии); commandCached держит её снимок
    // DEFAULT_HOOK_TTL_MS, чтобы тик раз в секунду не дёргал команду без надобности.
    const telemetryPromise = commandCached('list_telemetry', { hours: 24 });

    const [tasks, questions, audit, reminders, telemetry] = await Promise.allSettled([
        hook('tasks.summary'),
        hook('questions.pending'),
        hook('journal.audit', { limit: 100 }),
        hook('reminders.due'),
        telemetryPromise,
    ]);

    setCount('count-tasks', tasks.status === 'fulfilled' ? tasks.value.total : NaN);
    setCount('count-questions', questions.status === 'fulfilled' ? questions.value.count : NaN);
    setCount('count-review', audit.status === 'fulfilled' ? audit.value.unresolvedCount : NaN);
    setCount('count-reminders', reminders.status === 'fulfilled' ? reminders.value.count : NaN);
    setCount('count-actions', audit.status === 'fulfilled' ? audit.value.actionsCount : NaN);
    setCount('count-telemetry', telemetry.status === 'fulfilled' && telemetry.value?.totals ? telemetry.value.totals.requests : NaN);

    const auth = [tasks, questions, audit, reminders, telemetry].some((result) => result.status === 'rejected' && result.reason instanceof AuthError);
    if (auth) throw new AuthError('нет токена');
}

/* ---------- точечное обновление списков ---------- */

// Автообновление не должно перерисовывать всё: иначе сбрасывается ввод в поле
// «своя метка», теряется фокус и прокрутка. Обновляем только изменившиеся узлы.
function isUserBusy() {
    const element = document.activeElement;
    if (!element) return false;
    if (element.isContentEditable) return true;
    return ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName);
}

function applyList(container, items, keyOf, signatureOf, render, emptyHtml) {
    if (!items.length) {
        if (container.dataset.empty !== '1') {
            container.innerHTML = emptyHtml;
            container.dataset.empty = '1';
        }
        return;
    }
    delete container.dataset.empty;

    const existing = new Map();
    container.querySelectorAll('[data-list-key]').forEach((node) => existing.set(node.dataset.listKey, node));

    const wanted = new Set();
    const ordered = [];

    items.forEach((item) => {
        const key = String(keyOf(item));
        const signature = String(signatureOf(item));
        wanted.add(key);

        let node = existing.get(key);
        if (node && node.dataset.listSig === signature) {
            ordered.push(node);
            return;
        }

        const holder = document.createElement('template');
        holder.innerHTML = render(item).trim();
        const fresh = holder.content.firstElementChild;
        fresh.dataset.listKey = key;
        fresh.dataset.listSig = signature;
        if (node) node.replaceWith(fresh);
        else container.append(fresh);
        ordered.push(fresh);
    });

    container.querySelectorAll('[data-list-key]').forEach((node) => {
        if (!wanted.has(node.dataset.listKey)) node.remove();
    });

    const current = Array.from(container.children);
    if (current.length !== ordered.length || current.some((node, index) => node !== ordered[index])) {
        container.replaceChildren(...ordered);
    }
}

/* ---------- задачи ---------- */

async function loadBoard() {
    // Доска — обзорный экран: все задачи приходят одним хуком tasks.board,
    // а подзадачи раскладываются по parentId на клиенте (без отдельных запросов).
    const board = await hook('tasks.board', { limit: BOARD_LIMIT });
    const allTasks = Array.isArray(board.tasks) ? board.tasks : [];
    state.allTasks = allTasks;

    // Раскрытые чек-листы берут детей из того же снимка: отдельного запроса на подзадачи нет,
    // но после создания/галочки состояние должно догнать новый снимок.
    if (state.openSubtasks.size) {
        await Promise.all(Array.from(state.openSubtasks).map((parentId) => loadSubtasks(parentId)));
    }

    let tasks = allTasks.filter((task) => !task.parentId);
    if (state.tag) {
        const tag = String(state.tag).replace(/^#/, '').toLowerCase();
        tasks = tasks.filter((task) => (task.tags || []).map((item) => String(item).toLowerCase()).includes(tag));
    }

    state.boardTasks = tasks.slice().sort((a, b) => (Number(a.position) || 0) - (Number(b.position) || 0)
        || String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
        || String(a.id).localeCompare(String(b.id)));

    renderBoard();

    const parts = [tasks.length ? `${tasks.length} карточек` : ''];
    if (state.tag) parts.push('тег #' + state.tag);
    $('tasks-meta').textContent = parts.filter(Boolean).join(' · ');
    setCount('count-tasks', allTasks.length);
}

function boardColumnTasks(status) {
    return state.boardTasks.filter((task) => task.status === status);
}

function renderBoard() {
    BOARD_COLUMNS.forEach((column) => {
        const items = boardColumnTasks(column.status);
        $('board-count-' + column.status).textContent = String(items.length);

        applyList(
            $('board-body-' + column.status),
            items,
            (task) => task.id,
            boardSignature,
            renderBoardCard,
            '<div class="empty board-empty">Пока пусто.</div>');
    });
}

// Ключ перерисовки карточки: без статуса/позиции/подзадач карточка осталась бы
// на старом месте после move, а счётчик не обновился бы после подзадачи.
function boardSignature(task) {
    return [
        task.status,
        task.position ?? 0,
        task.parentId ?? '',
        task.subtasksCount ?? 0,
        task.subtasksDoneCount ?? 0,
        task.priority,
        task.title,
        (task.tags || []).join(','),
        task.updatedAt || task.createdAt,
        state.openSubtasks.has(task.id) ? 'open' : '',
        subtaskSignature(task.id),
        state.drafts[task.id] || '',
        state.subtaskErrors[task.id] || '',
    ].join('|');
}

function subtaskSignature(parentId) {
    if (!state.openSubtasks.has(parentId)) return '';
    return (state.subtasks.get(parentId) || [])
        .map((item) => item.id + ':' + item.status)
        .join(',');
}

function priorityBadge(priority) {
    const value = Number(priority) || 2;
    const title = PRIORITY_RU[value] || String(value);
    return `<span class="priority priority-${value}" title="приоритет: ${esc(title)}">${esc(title)}</span>`;
}

function subtaskRows(parentId) {
    const items = state.subtasks.get(parentId) || [];
    if (!items.length) return '<div class="subtask-empty">Подзадач нет</div>';

    return items.map((item) => {
        const closed = item.status === 'done' || item.status === 'cancelled';
        return `<label class="subtask${closed ? ' is-closed' : ''}">
            <input type="checkbox" data-subtask-toggle="${esc(item.id)}"${item.status === 'done' ? ' checked' : ''}>
            <span class="subtask-title">${esc(item.title)}</span>
        </label>`;
    }).join('');
}

function subtaskBox(task) {
    const count = Number(task.subtasksCount) || 0;
    const done = Number(task.subtasksDoneCount) || 0;
    const open = state.openSubtasks.has(task.id);
    const label = count > 0 ? `Подзадачи: ${count} · готово ${done}` : 'Подзадачи';
    const draft = state.drafts[task.id] || '';
    const error = state.subtaskErrors[task.id]
        ? `<span class="meta subtask-error" data-subtask-error="${esc(task.id)}">${esc(state.subtaskErrors[task.id])}</span>`
        : '';

    return `<div class="subtask-box">
        <button type="button" class="btn small" data-subtasks-open="${esc(task.id)}" aria-expanded="${open}">${esc(label)}</button>
        ${open ? `<div class="subtask-list">
            ${subtaskRows(task.id)}
            <div class="subtask-add">
                <input class="subtask-input" data-subtask-input="${esc(task.id)}" value="${esc(draft)}" placeholder="Добавить подзадачу">
                <button type="button" class="btn small" data-subtask-add="${esc(task.id)}">добавить</button>
            </div>
            ${error}
        </div>` : ''}
    </div>`;
}

function renderBoardCard(task) {
    // Статусы меняются тем же PATCH, что и в карточке задачи; на доске — прямо из карточки.
    const statusButtons = ['new', 'in_progress', 'needs_review', 'done', 'cancelled']
        .filter((status) => status !== task.status)
        .map((status) => `<button type="button" class="btn small" data-board-status="${esc(status)}" data-board-status-id="${esc(task.id)}">${esc(STATUS_ACTION_RU[status] || STATUS_RU[status] || status)}</button>`)
        .join('');

    return `<article class="board-card" data-board-card="${esc(task.id)}" data-task="${esc(task.id)}" draggable="true">
        <div class="board-card-head">
            <div class="board-card-title">${esc(task.title)}</div>
            ${priorityBadge(task.priority)}
        </div>
        ${tagChips(task.tags)}
        ${subtaskBox(task)}
        <div class="board-card-status">${statusButtons}</div>
        <div class="board-card-actions">
            <button type="button" class="btn small danger" data-delete-task="${esc(task.id)}" data-delete-mode="cascade">Удалить с подзадачами</button>
            <button type="button" class="btn small" data-delete-task="${esc(task.id)}" data-delete-mode="detach">Удалить, оставив подзадачи</button>
        </div>
    </article>`;
}

async function loadSubtasks(parentId) {
    const items = (state.allTasks || []).filter((task) => String(task.parentId || '') === String(parentId));
    state.subtasks.set(parentId, items);
}

async function toggleSubtasks(parentId) {
    if (state.openSubtasks.has(parentId)) {
        state.openSubtasks.delete(parentId);
        renderBoard();
        return;
    }

    state.openSubtasks.add(parentId);
    try {
        await loadSubtasks(parentId);
    } catch (error) {
        if (error instanceof AuthError) throw error;
        state.subtasks.set(parentId, []);
    }
    renderBoard();
}

async function addSubtask(parentId) {
    const text = (state.drafts[parentId] || '').trim();
    if (!text) {
        state.subtaskErrors[parentId] = 'Введите текст подзадачи.';
        renderBoard();
        return;
    }

    delete state.subtaskErrors[parentId];
    try {
        await command('add_task', { text, parentId });
        delete state.drafts[parentId];
        state.openSubtasks.add(parentId);
        // Поле могло исчезнуть вместе с фокусом: иначе тик автообновления замолчит навсегда.
        state.editing = false;
        await withFreshData(() => Promise.all([loadSubtasks(parentId), loadBoard()]));
        renderBoard();
    } catch (error) {
        if (error instanceof AuthError) throw error;
        state.subtaskErrors[parentId] = 'Не удалось создать подзадачу.';
        renderBoard();
    }
}

async function toggleSubtask(subtaskId) {
    const entry = Array.from(state.subtasks.entries())
        .find(([, items]) => items.some((item) => item.id === subtaskId));
    if (!entry) return;

    const child = entry[1].find((item) => item.id === subtaskId);
    const status = child.status === 'done' ? 'new' : 'done';
    try {
        await command('patch_task', { taskId: subtaskId, status });
        await withFreshData(async () => {
            await loadSubtasks(entry[0]);
            await loadBoard();
        });
    } catch (error) {
        if (error instanceof AuthError) throw error;
        showBanner('Не удалось изменить подзадачу.');
        await withFreshData(() => loadBoard());
    }
}

async function deleteTask(taskId, mode) {
    const task = state.boardTasks.find((item) => item.id === taskId);
    const count = task ? Number(task.subtasksCount) || 0 : 0;
    const message = mode === 'detach'
        ? `Удалить задачу? Подзадачи станут самостоятельными. Подзадач: ${count}.`
        : `Удалить задачу вместе со всеми подзадачами? Подзадач: ${count}.`;
    if (!confirmAction(message)) return;

    // Каскад задевает подзадачи: выбираем явную команду удаления.
    try {
        // Каскад требует явного подтверждения: хост читает его из query (§2.5).
        if (mode === 'detach') await command('delete_task_detach', { taskId });
        else await commandWithConfirm('delete_task_cascade', { taskId });
        state.openSubtasks.delete(taskId);
        state.subtasks.delete(taskId);
        delete state.drafts[taskId];
        delete state.subtaskErrors[taskId];
        await withFreshData(() => Promise.all([loadBoard(), refreshTally()]));
    } catch (error) {
        if (error instanceof AuthError) throw error;
        showBanner('Не удалось удалить задачу.');
    }
}

async function moveTask(taskId, status, position) {
    if (!isBoardDesktop()) return false;

    state.dragging = true;
    try {
        await command('move_task', { taskId, status, position });
        // Ответ move приходит без тегов (ограничение П2), поэтому карточку из него
        // не рисуем, а перезапрашиваем доску — как это делает автообновление.
        await withFreshData(() => Promise.all([loadBoard(), refreshTally()]));
        return true;
    } catch (error) {
        if (error instanceof AuthError) throw error;
        showBanner('Не удалось переместить задачу.');
        await withFreshData(() => loadBoard());
        return false;
    } finally {
        state.dragging = false;
        state.dragId = null;
    }
}

function selectBoardTab(status) {
    state.boardTab = status;
    BOARD_COLUMNS.forEach((column) => {
        const tab = $('board-tab-' + column.status);
        if (tab) tab.classList.toggle('is-active', column.status === status);
        const node = $('board-column-' + column.status);
        if (node) node.classList.toggle('is-active', column.status === status);
    });
}

function setCancelledCollapsed(collapsed) {
    state.cancelledCollapsed = collapsed;
    const column = $('board-column-cancelled');
    if (column) column.classList.toggle('board-column-collapsed', collapsed);
    const button = $('board-toggle-cancelled');
    if (button) button.textContent = collapsed ? 'Показать отменённые' : 'Свернуть';
}

// Тег — метка, а не текст: чип кликабелен и ставит фильтр по тегу (повторный клик снимает).
function tagChips(tags) {
    if (!Array.isArray(tags) || !tags.length) return '';
    return '<div class="card-tags">' + tags
        .map((tag) => `<button type="button" class="tag" data-tag="${esc(tag)}">#${esc(tag)}</button>`)
        .join('') + '</div>';
}

/* ---------- разбор ---------- */

async function loadReview() {
    const audit = await hook('journal.audit', { limit: 100 });
    const items = Array.isArray(audit.unresolved) ? audit.unresolved : [];
    const list = $('review-list');
    $('review-meta').textContent = items.length ? `${items.length} фраз` : '';
    setCount('count-review', items.length);

    applyList(
        list,
        items,
        (item) => item.id,
        (item) => [item.label, item.score, item.intent, item.error, item.hintedIntent].join('|'),
        (item) => `
        <div class="card" style="cursor:default">
            <div class="card-main">
                <div class="card-title">«${esc(item.inputText)}»</div>
                <div class="card-sub">
                    ${esc(item.source)} · ${esc(formatTime(item.createdAt))} ·
                    ${esc(item.intent)} / ${Number(item.score).toFixed(2)} · ${esc(item.model)}
                    ${item.error ? ' · <span style="color:var(--bad)">' + esc(item.error) + '</span>' : ''}
                </div>
                <div class="label-row">
                    <button class="btn small primary" data-label="add_task" data-id="${esc(item.id)}">В задачи</button>
                    <button class="btn small" data-label="complete_task" data-id="${esc(item.id)}">Завершить</button>
                    <button class="btn small" data-label="list_tasks" data-id="${esc(item.id)}">Список</button>
                    <input class="mono" data-custom="${esc(item.id)}" placeholder="своя метка" style="width:120px">
                    <button class="btn small" data-custom-save="${esc(item.id)}">пометить</button>
                </div>
            </div>
        </div>`,
        '<div class="empty">Всё разобрано — неуверенных фраз нет.</div>');
}

async function labelRecord(id, label) {
    if (!label) return;
    await command('label_classification', { id, label });
    await withFreshData(() => Promise.all([loadReview(), loadBoard(), refreshTally()]));
}

/* ---------- вопросы ---------- */

async function loadQuestions() {
    const list = $('questions-list');
    const payload = await commandCached('list_questions', { limit: 100 });
    const questions = Array.isArray(payload.questions) ? payload.questions : [];
    $('questions-meta').textContent = questions.length ? `${questions.length} вопросов` : '';
    setCount('count-questions', questions.length);

    applyList(
        list,
        questions,
        (q) => q.id,
        (q) => [q.taskId || '', q.question, q.answer, q.model || ''].join('|'),
        (q) => `
        <article class="card question-card" data-question-id="${esc(q.id)}" style="padding: 16px; margin-bottom: 12px; background: var(--bg-card); border: 1px solid var(--border); border-radius: 8px;">
            <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 8px;">
                <h3 style="margin: 0; font-size: 15px; font-weight: 600;">${esc(q.question)}</h3>
                <div style="display: flex; gap: 8px; align-items: center; flex-shrink: 0;">
                    ${q.taskId
                        ? `<a href="#" class="btn small mono" data-task="${esc(q.taskId)}">Задача #${esc(String(q.taskId).slice(0, 8))}</a>`
                        : `<button class="btn small primary" type="button" data-create-task="${esc(q.id)}">+ В задачу</button>`}
                </div>
            </div>
            <div class="question-answer" style="margin: 8px 0; padding: 10px 14px; background: var(--bg); border-left: 3px solid var(--accent); border-radius: 4px; font-size: 14px; line-height: 1.5; color: var(--text);">
                ${esc(q.answer || '—')}
            </div>
            <div class="meta" style="font-size: 12px; color: var(--muted); display: flex; gap: 12px; flex-wrap: wrap;">
                <span>${esc(formatTime(q.createdAt))}</span>
                <span>источник: <b>${esc(q.source)}</b></span>
                ${q.model ? `<span>модель: <b>${esc(q.model)}</b></span>` : ''}
                ${q.durationMs != null ? `<span>${q.durationMs} мс</span>` : ''}
            </div>
        </article>`,
        '<div class="empty">Вопросов ещё не задавали.</div>');
}

/* ---------- действия ---------- */

async function loadActions(query = '') {
    const payload = await commandCached('list_actions', { limit: 100, query: query || undefined });
    const actions = Array.isArray(payload.actions) ? payload.actions : [];
    const body = $('actions-table').querySelector('tbody');
    $('actions-meta').textContent = actions.length ? `${actions.length} записей` : (query ? 'Ничего не найдено' : '');
    if (!query) setCount('count-actions', actions.length);

    applyList(
        body,
        actions,
        (action) => action.id,
        (action) => [action.outcome, action.durationMs, action.command, action.error, action.taskId].join('|'),
        (action) => `
        <tr>
            <td class="mono">${esc(formatTime(action.createdAt))}</td>
            <td>${esc(action.source)}</td>
            <td class="outcome-${esc(action.outcome)}">${esc(OUTCOME_RU[action.outcome] || action.outcome)}</td>
            <td>${esc(action.intent || '')}</td>
            <td class="mono">${esc(action.command || '')}</td>
            <td class="mono">${action.durationMs ?? ''}</td>
            <td>${action.taskId
                ? `<a href="#" class="mono" data-task="${esc(action.taskId)}">${esc(String(action.taskId).slice(0, 8))}</a>`
                : '<span class="muted">—</span>'}</td>
        </tr>`,
        `<tr><td colspan="7" class="empty">${query ? 'Ничего не найдено по запросу.' : 'Действий ещё не было.'}</td></tr>`);
}

/* ---------- телеметрия ---------- */

function formatBytes(bytes) {
    if (!bytes || bytes === 0) return '0 Б';
    if (bytes < 1024) return bytes + ' Б';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' КБ';
    return (bytes / (1024 * 1024)).toFixed(1) + ' МБ';
}

async function loadTelemetry() {
    const hours = state.telemetryHours || 24;
    const telemetry = await commandCached('list_telemetry', { hours });

    setCount('count-telemetry', telemetry.totals.requests);
    $('telemetry-meta').textContent = `${telemetry.totals.requests} запросов за ${hours} ч · с ${formatTime(telemetry.since)}`;

    $('telemetry-requests').textContent = telemetry.totals.requests;
    $('telemetry-errors').textContent = telemetry.totals.errors;
    $('telemetry-avg-duration').textContent = `${telemetry.totals.avgDurationMs} мс`;
    $('telemetry-audio-bytes').textContent = formatBytes(telemetry.totals.audioBytes);

    const epTable = $('telemetry-endpoints-table');
    if (epTable) {
        const epBody = epTable.querySelector('tbody');
        if (epBody) {
            epBody.innerHTML = (telemetry.byEndpoint || []).map((ep) => `
                <tr>
                    <td class="mono">${esc(ep.endpoint)}</td>
                    <td class="mono">${ep.requests}</td>
                    <td class="mono ${ep.errors > 0 ? 'err' : ''}">${ep.errors}</td>
                    <td class="mono">${ep.avgDurationMs}</td>
                    <td class="mono">${formatBytes(ep.audioBytes)}</td>
                </tr>`).join('') || '<tr><td colspan="5" class="empty">Запросов за это окно не было.</td></tr>';
        }
    }

    const srcTable = $('telemetry-sources-table');
    if (srcTable) {
        const srcBody = srcTable.querySelector('tbody');
        if (srcBody) {
            srcBody.innerHTML = (telemetry.bySource || []).map((src) => `
                <tr>
                    <td class="mono">${esc(src.source)}</td>
                    <td class="mono">${src.requests}</td>
                    <td class="mono ${src.errors > 0 ? 'err' : ''}">${src.errors}</td>
                </tr>`).join('') || '<tr><td colspan="3" class="empty">Источников за это окно не было.</td></tr>';
        }
    }

    // Данные для тренировки wake-word (T159 П4): только снимок-хук, без прямых
    // запросов к предметным эндпоинтам телеметрии (T144 П4). Без модуля telemetry
    // хук недоступен — панель живёт дальше.
    try {
        const wakeWord = await hook('telemetry.wake.dataset');
        if (wakeWord) renderWakeWord(wakeWord);
    } catch (error) {
        if (error instanceof AuthError) throw error;
        const lastLabeled = $('wake-word-last-labeled');
        if (lastLabeled) lastLabeled.textContent = 'хук недоступен';
    }
}

function renderWakeWord(data) {
    const stats = data.stats || {};
    const byLabel = data.byLabel || {};
    const set = (id, value) => {
        const element = $(id);
        if (element) element.textContent = value;
    };

    set('wake-word-total', stats.totalSamples ?? 0);
    set('wake-word-tp', byLabel.TP ?? 0);
    set('wake-word-confuser', byLabel.CONFUSER ?? 0);
    set('wake-word-speech-neg', byLabel.SPEECH_NEG ?? 0);
    set('wake-word-noise', byLabel.NOISE ?? 0);
    set('wake-word-review', stats.reviewQueueCount ?? 0);
    set('wake-word-discard', byLabel.DISCARD ?? 0);
    set('wake-word-last-labeled', data.lastLabeledAt ? formatTime(data.lastLabeledAt) : '—');
}

/* ---------- карточка задачи ---------- */

async function openTask(id, options = {}) {
    const force = options.force === true;
    const sameTask = state.detailId === id;
    state.taskId = id;
    $('detail').hidden = false;

    if (force || !sameTask) {
        state.detailId = id;
        $('detail-title').textContent = 'Загрузка…';
        $('detail-body').innerHTML = '';
        state.detailSig = null;
        releaseAudioUrls();
    }

    const [taskPayload, actionsPayload, classificationsPayload] = await Promise.all([
        command('get_task', { taskId: id }),
        commandCached('list_actions', { taskId: id, limit: 100 }),
        commandCached('list_classifications', { taskId: id, limit: 50 }),
    ]);
    const task = taskPayload && taskPayload.task ? taskPayload.task : taskPayload;
    const actions = Array.isArray(actionsPayload.actions) ? actionsPayload.actions : [];
    const classifications = Array.isArray(classificationsPayload.entries) ? classificationsPayload.entries : [];

    // Автообновление не должно перерисовывать карточку, если ничего не поменялось:
    // иначе прокрутка таймлайна прыгает к началу каждые пять секунд, а играющее
    // аудио обрывается. Фразы входят в ключ: без них новые записи не появятся.
    const signature = [
        task.id, task.updatedAt, task.status, task.title,
        actions.length, actions[0]?.id ?? '',
        classifications.length,
        classifications[0]?.id ?? '',
        classifications[classifications.length - 1]?.id ?? '',
    ].join('|');
    if (!force && state.detailSig === signature) return;
    state.detailSig = signature;
    releaseAudioUrls();

    $('detail-title').textContent = task.title;

    const buttons = ['new', 'in_progress', 'needs_review', 'done', 'cancelled']
        .filter((status) => status !== task.status)
        .map((status) => `<button class="btn small" data-set-status="${esc(status)}">${esc(STATUS_ACTION_RU[status] || STATUS_RU[status] || status)}</button>`)
        .join('');

    const timeline = actions.length
        ? actions.map((action) => `
            <div class="entry">
                <div class="entry-top">
                    <span class="outcome-${esc(action.outcome)}">${esc(OUTCOME_RU[action.outcome] || action.outcome)}</span>
                    <span class="muted mono">${esc(formatTime(action.createdAt))} · ${action.durationMs ?? '?'} мс</span>
                </div>
                <div class="entry-meta">
                    ${esc(action.source)}${action.command ? ' · команда ' + esc(action.command) : ''}
                    ${action.error ? ' · <span style="color:var(--bad)">' + esc(action.error) + '</span>' : ''}
                </div>
            </div>`).join('')
        : '<div class="empty">Действий по этой задаче нет.</div>';

    const phrases = classifications.length
        ? classifications.map((item) => `
            <div class="entry phrase" data-phrase="${esc(item.id)}">
                <div class="entry-top">
                    <span class="phrase-text">«${esc(item.inputText)}»</span>
                    <span class="muted mono">${esc(formatTime(item.createdAt))}</span>
                </div>
                <div class="entry-meta">
                    ${esc(item.source)} · <span class="phrase-intent mono">${esc(item.intent)}</span> · ${esc(formatScore(item.score))}
                    ${item.confident === false ? '<span class="phrase-flag">неуверенно</span>' : ''}
                    ${item.error ? `<span class="phrase-flag is-bad">${esc(item.error)}</span>` : ''}
                </div>
                <div class="entry-meta">модель: <span class="mono">${esc(item.model)}</span></div>
                ${item.hasAudio === true ? `
                <div class="phrase-audio">
                    <button type="button" class="btn small" data-audio-play="${esc(item.id)}">▶ прослушать</button>
                    <audio controls preload="none" data-audio-player="${esc(item.id)}" hidden></audio>
                    <span class="muted" data-audio-status="${esc(item.id)}"></span>
                </div>` : ''}
            </div>`).join('')
        : '<div class="empty">Связанных фраз нет.</div>';

    const meta = task.meta
        ? `<pre class="result" style="max-height:160px">${esc(JSON.stringify(task.meta, null, 2))}</pre>`
        : '<span class="muted">нет</span>';

    $('detail-body').innerHTML = `
        <dl class="kv">
            <dt>id</dt><dd class="mono">${esc(task.id)}</dd>
            <dt>статус</dt><dd><span class="status status-${esc(task.status)}">${esc(STATUS_RU[task.status] || task.status)}</span></dd>
            <dt>источник</dt><dd>${esc(task.source)}</dd>
            <dt>приоритет</dt><dd>${esc(task.priority)}</dd>
            <dt>создана</dt><dd>${esc(formatTime(task.createdAt))}</dd>
            <dt>изменена</dt><dd>${esc(formatTime(task.updatedAt))}</dd>
            <dt>фраза</dt><dd>«${esc(task.rawText)}»</dd>
            <dt>теги</dt><dd>${tagChips(task.tags) || '<span class="muted">—</span>'}</dd>
        </dl>
        <div>
            <div class="section-title">Действия</div>
            <div class="timeline">${timeline}</div>
        </div>
        <div>
            <div class="section-title">История распознавания</div>
            <div class="timeline phrases">${phrases}</div>
        </div>
        <div>
            <div class="section-title">Разбор (meta)</div>
            ${meta}
        </div>
        <div class="row-actions">${buttons}</div>`;
}

async function setTaskStatus(status) {
    if (!state.taskId) return;
    await command('patch_task', { taskId: state.taskId, status });
    await withFreshData(() => Promise.all([loadBoard(), openTask(state.taskId, { force: true }), refreshTally()]));
}

async function setBoardTaskStatus(taskId, status) {
    try {
        await command('patch_task', { taskId, status });
        await withFreshData(() => Promise.all([loadBoard(), refreshTally()]));
    } catch (error) {
        if (error instanceof AuthError) throw error;
        showBanner('Не удалось изменить статус задачи.');
        await withFreshData(() => loadBoard());
    }
}

/* ---------- приём ---------- */

async function submitIntake(event) {
    event.preventDefault();
    const text = $('intake-text').value.trim();
    if (!text) return;

    const result = $('intake-result');
    result.hidden = false;
    result.textContent = 'Отправляю…';

    try {
        const response = await command('intake', { text, source: $('intake-source').value });
        result.textContent = JSON.stringify(response, null, 2);
        $('intake-text').value = '';
        await Promise.all([refreshTally(), loadActions()]);
    } catch (error) {
        result.textContent = 'Ошибка: ' + error.message;
    }
}

async function switchTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.tile').forEach((node) => {
        node.classList.toggle('is-active', node.dataset.tab === tab);
    });
    $('panel-tasks').hidden = tab !== 'tasks';
    $('panel-questions').hidden = tab !== 'questions';
    $('panel-review').hidden = tab !== 'review';
    $('panel-intake').hidden = tab !== 'intake';
    $('panel-actions').hidden = tab !== 'actions';
    $('panel-telemetry').hidden = tab !== 'telemetry';

    await reload();
}

async function reload(options = {}) {
    const force = options.force === true;
    // Ручное обновление обходит свежесть снимков; тик опирается на ttlMs хуков.
    state.forceFetch = force;
    try {
        showBanner('');
        await loadWidgetsDeck();
        await refreshTally();

        // Пока в поле ввода печатают или карточку тащат, списки не трогаем: обновим
        // табло и статус, а разметку — когда фокус уйдёт (или нажали «обновить»).
        if (!force && (isUserBusy() || state.dragging || state.editing)) return;

        if (state.tab === 'tasks') await loadBoard();
        else if (state.tab === 'questions') await loadQuestions();
        else if (state.tab === 'review') await loadReview();
        else if (state.tab === 'actions') await loadActions($('actions-search')?.value.trim() || '');
        else if (state.tab === 'telemetry') await loadTelemetry();
        if (state.taskId) await openTask(state.taskId, { force });
    } catch (error) {
        if (error instanceof AuthError) {
            showBanner('Нужен bearer-токен: введите его справа и нажмите «сохранить».');
            setServerStatus('нет доступа', 'down');
        } else {
            showBanner('Ошибка: ' + error.message);
            setServerStatus('ошибка', 'down');
        }
    } finally {
        state.forceFetch = false;
    }
}

async function ping() {
    try {
        const health = await api('/api/health');
        setServerStatus('на связи · ' + formatTime(health.utc), 'up');
        showBanner('');
    } catch (error) {
        setServerStatus(error instanceof AuthError ? 'нет доступа' : 'нет связи', 'down');
        if (error instanceof AuthError) showBanner('Нужен bearer-токен: введите его справа и нажмите «сохранить».');
    }
}

/* ---------- события ---------- */

document.addEventListener('click', async (event) => {
    const widgetRefresh = closestOf(event.target, '[data-widget-refresh]');
    if (widgetRefresh) {
        const widgetId = widgetRefresh.dataset.widgetRefresh;
        await withFreshData(async () => {
            await hook(widgetId, { force: true });
            await loadWidgetsDeck();
        });
        return;
    }

    // Чип тега живёт внутри карточки задачи: сначала он, иначе клик по тегу откроет задачу.
    const tagChip = closestOf(event.target, '[data-tag]');
    if (tagChip) {
        event.preventDefault();
        event.stopPropagation();
        state.tag = state.tag === tagChip.dataset.tag ? '' : tagChip.dataset.tag;
        await loadBoard();
        return;
    }

    // Поле «Добавить подзадачу» не открывает карточку задачи.
    if (closestOf(event.target, '[data-subtask-input]')) return;

    const subtasksOpen = closestOf(event.target, '[data-subtasks-open]');
    if (subtasksOpen) {
        await toggleSubtasks(subtasksOpen.dataset.subtasksOpen);
        return;
    }

    const subtaskToggle = closestOf(event.target, '[data-subtask-toggle]');
    if (subtaskToggle) {
        await toggleSubtask(subtaskToggle.dataset.subtaskToggle);
        return;
    }

    const subtaskAdd = closestOf(event.target, '[data-subtask-add]');
    if (subtaskAdd) {
        await addSubtask(subtaskAdd.dataset.subtaskAdd);
        return;
    }

    const deleteButton = closestOf(event.target, '[data-delete-task]');
    if (deleteButton) {
        await deleteTask(deleteButton.dataset.deleteTask, deleteButton.dataset.deleteMode);
        return;
    }

    // Кнопки статусов на карточке доски: тот же PATCH, что и в панели задачи.
    const boardStatus = closestOf(event.target, '[data-board-status]');
    if (boardStatus) {
        await setBoardTaskStatus(boardStatus.dataset.boardStatusId, boardStatus.dataset.boardStatus);
        return;
    }

    // Аудио в карточке качается только по нажатию: preload="none" и src не задан.
    const audioButton = closestOf(event.target, '[data-audio-play]');
    if (audioButton) {
        event.preventDefault();
        await playPhraseAudio(audioButton.dataset.audioPlay);
        return;
    }

    const target = closestOf(event.target, '[data-task]');
    if (target) {
        event.preventDefault();
        await openTask(target.dataset.task, { force: true });
        return;
    }

    const labelButton = closestOf(event.target, '[data-label]');
    if (labelButton) {
        await labelRecord(labelButton.dataset.id, labelButton.dataset.label);
        return;
    }

    const customSave = closestOf(event.target, '[data-custom-save]');
    if (customSave) {
        const id = customSave.dataset.customSave;
        const input = document.querySelector(`[data-custom="${id}"]`);
        await labelRecord(id, input.value.trim());
        return;
    }

    const statusButton = closestOf(event.target, '[data-set-status]');
    if (statusButton) {
        await setTaskStatus(statusButton.dataset.setStatus);
        return;
    }

    const telemetryHoursChip = closestOf(event.target, '[data-telemetry-hours]');
    if (telemetryHoursChip) {
        event.preventDefault();
        const hours = parseInt(telemetryHoursChip.dataset.telemetryHours, 10);
        if (hours > 0) {
            state.telemetryHours = hours;
            document.querySelectorAll('[data-telemetry-hours]').forEach((node) => {
                node.classList.toggle('is-active', node === telemetryHoursChip);
            });
            await loadTelemetry();
        }
    }
});

// Вкладки колонок нужны только на мобильной ширине: на десктопе видны все пять.
$('board-tabs').addEventListener('click', (event) => {
    const tab = closestOf(event.target, '[data-board-tab]');
    if (!tab) return;
    selectBoardTab(tab.dataset.boardTab);
});

// «Отменено» сворачивается кликом по шапке; состояние не запоминается между загрузками.
$('board-head-cancelled').addEventListener('click', () => {
    setCancelledCollapsed(!state.cancelledCollapsed);
});

// Черновик подзадачи живёт в состоянии, пока поле в фокусе: автообновление его не сбрасывает.
document.addEventListener('input', (event) => {
    const input = closestOf(event.target, '[data-subtask-input]');
    if (!input) return;
    const id = input.dataset.subtaskInput;
    state.drafts[id] = input.value;
    state.editing = true;
    if (state.subtaskErrors[id]) {
        delete state.subtaskErrors[id];
        renderBoard();
    }
});

document.addEventListener('focusout', (event) => {
    if (closestOf(event.target, '[data-subtask-input]')) state.editing = false;
});

// Перетаскивание: только десктоп. Позиция — индекс в целевой колонке при отрисовке.
document.addEventListener('dragstart', (event) => {
    if (!isBoardDesktop()) {
        event.preventDefault();
        return;
    }
    const card = closestOf(event.target, '[data-board-card]');
    if (!card) return;

    state.dragging = true;
    state.dragId = card.dataset.boardCard;
    if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', state.dragId);
    }
});

document.addEventListener('dragover', (event) => {
    if (!isBoardDesktop() || !state.dragId) return;
    const column = closestOf(event.target, '[data-column]');
    if (!column) return;
    event.preventDefault();

    const card = closestOf(event.target, '[data-board-card]');
    state.dragAfter = false;
    if (card && typeof card.getBoundingClientRect === 'function' && typeof event.clientY === 'number') {
        const rect = card.getBoundingClientRect();
        state.dragAfter = rect.height > 0 && event.clientY - rect.top > rect.height / 2;
    }
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
});

document.addEventListener('drop', async (event) => {
    if (!isBoardDesktop() || !state.dragId) return;
    const column = closestOf(event.target, '[data-column]');
    if (!column) return;
    event.preventDefault();

    const status = column.dataset.column;
    const draggedId = state.dragId;
    const card = closestOf(event.target, '[data-board-card]');
    const columnTasks = boardColumnTasks(status).filter((task) => task.id !== draggedId);

    let position = columnTasks.length;
    if (card) {
        const at = columnTasks.findIndex((task) => task.id === card.dataset.boardCard);
        if (at >= 0) position = at + (state.dragAfter ? 1 : 0);
    }

    state.dragAfter = false;
    await moveTask(draggedId, status, position);
});

document.addEventListener('dragend', () => {
    state.dragging = false;
    state.dragId = null;
    state.dragAfter = false;
});

document.querySelectorAll('.tile[data-tab]').forEach((node) => {
    node.addEventListener('click', () => switchTab(node.dataset.tab));
});

$('detail-close').addEventListener('click', () => {
    state.taskId = null;
    state.detailId = null;
    state.detailSig = null;
    releaseAudioUrls();
    $('detail').hidden = true;
});

$('intake-form').addEventListener('submit', submitIntake);


$('questions-list')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-create-task]');
    if (!btn) return;
    const qid = btn.dataset.createTask;
    btn.disabled = true;
    try {
        const created = await command('question_to_task', { questionId: qid });
        showBanner(`Задача создана: ${created.title || ''}`, 'ok');
        await withFreshData(() => Promise.all([loadQuestions(), loadBoard(), refreshTally()]));
    } catch (err) {
        showBanner(`Ошибка: ${err.message}`);
    } finally {
        btn.disabled = false;
    }
});

let actionsSearchTimer = null;
$('actions-search')?.addEventListener('input', (e) => {
    clearTimeout(actionsSearchTimer);
    actionsSearchTimer = setTimeout(() => {
        loadActions(e.target.value.trim());
    }, 300);
});

$('save-token').addEventListener('click', async () => {
    state.token = $('token').value.trim();
    localStorage.setItem('kouki.token', state.token);
    await ping();
    await reload();
});

$('refresh').addEventListener('click', () => reload({ force: true }));

document.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && state.tab === 'intake') {
        $('intake-form').requestSubmit();
    }
});

/* ---------- старт ---------- */

$('token').value = state.token;
setCancelledCollapsed(true);
selectBoardTab(state.boardTab);
switchTab('tasks').then(ping);
state.timer = setInterval(() => {
    if (document.hidden) return;
    if (state.tab === 'intake') return;
    // Тик не должен ломать перетаскивание или недописанную подзадачу.
    if (state.dragging || state.editing) return;
    // Тик идёт раз в POLL_FLOOR_MS, но в сеть hook() ходит только когда снимок
    // старше своего ttlMs — так шаг опроса задаётся головой конверта, а не таймером.
    reload();
}, POLL_FLOOR_MS);

console.info('Kouki dashboard: вкладка', TAB_IN_RU[state.tab]);
