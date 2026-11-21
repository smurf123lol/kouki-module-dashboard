(function () {
'use strict';

const state = {
    token: '',
    forceFetch: false,
    pollTimer: null,
    standaloneWidgetId: null,
};

const $ = (id) => document.getElementById(id);

function esc(val) {
    if (val === null || val === undefined) return '';
    return String(val)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function showBanner(msg, isError) {
    const el = $('banner');
    if (!el) return;
    if (!msg) {
        el.hidden = true;
        el.textContent = '';
        return;
    }
    el.hidden = false;
    el.textContent = msg;
    el.style.borderColor = isError ? 'var(--attention)' : 'var(--warning)';
    el.style.background = isError ? 'var(--attention-subtle)' : 'var(--warning-subtle)';
}

function setServerStatus(text, mode) {
    const el = $('server-status');
    if (!el) return;
    el.textContent = text;
    el.className = 'brand-sub' + (mode ? ' ' + mode : '');
}

function initToken() {
    try {
        if (typeof window !== 'undefined' && window.location) {
            const params = new URLSearchParams(window.location.search);
            const queryToken = params.get('token') || params.get('bearer');
            if (queryToken) {
                state.token = queryToken.trim();
                if (typeof localStorage !== 'undefined') {
                    localStorage.setItem('kouki.token', state.token);
                }
            }
        }
        if (!state.token && typeof localStorage !== 'undefined') {
            state.token = localStorage.getItem('kouki.token') || '';
        }
    } catch {
        state.token = '';
    }
    const input = $('token');
    if (input && state.token) {
        input.value = state.token;
    }
}

function saveToken() {
    const input = $('token');
    if (!input) return;
    state.token = input.value.trim();
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem('kouki.token', state.token);
        }
    } catch {}
    showBanner('Токен сохранён.');
    setTimeout(() => showBanner(''), 2500);
    loadWidgetsDeck(true);
}

/* ---------- сетевой слой ---------- */

async function apiFetch(url, options = {}) {
    const headers = options.headers || {};
    if (state.token) {
        headers.Authorization = 'Bearer ' + state.token;
    }
    if (state.forceFetch) {
        headers['Cache-Control'] = 'no-cache';
    }
    const res = await fetch(url, { ...options, headers });
    if (res.status === 401) {
        setServerStatus('нет доступа', 'down');
        showBanner('Нужен токен: введите его в шапке и сохраните.', true);
        throw new Error('401 unauthorized');
    }
    return res;
}

async function command(name, args = {}) {
    const res = await apiFetch('/api/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: name, args }),
    });
    if (!res.ok) {
        const text = await res.text();
        throw new Error(`Команда ${name} завершилась с ошибкой: ${text}`);
    }
    return res.json().catch(() => ({}));
}

async function checkHealth() {
    try {
        const res = await fetch('/api/health');
        if (res.ok) {
            setServerStatus('на связи', 'up');
        } else {
            setServerStatus('ошибка связи', 'down');
        }
    } catch {
        setServerStatus('нет связи', 'down');
    }
}

/* ---------- движок Adaptive Cards 1.5 ---------- */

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
    expr = (expr || '').trim();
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
                        if (item && item.id && (item.title !== undefined || item.rawText !== undefined)) {
                            itemContainer.addEventListener('click', (e) => {
                                if (e.target && (e.target.closest('.ac-action-btn') || e.target.closest('a'))) {
                                    return;
                                }
                                openTaskModal(item);
                            });
                        }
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
                    const titleSpan = document.createElement('span');
                    titleSpan.className = 'ac-fact-title';
                    titleSpan.textContent = evalTemplate(fact.title, data);
                    const valSpan = document.createElement('span');
                    valSpan.className = 'ac-fact-value';
                    valSpan.textContent = evalTemplate(fact.value, data);
                    row.appendChild(titleSpan);
                    row.appendChild(valSpan);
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
        btn.dataset.verb = action.verb || '';
        btn.addEventListener('click', async (e) => {
            if (e && typeof e.preventDefault === 'function') e.preventDefault();
            if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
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
        await loadWidgetsDeck(true);
    } catch (err) {
        showBanner('Ошибка действия: ' + err.message, true);
    }
}

/* ---------- загрузка и обновление колоды виджетов ---------- */

async function loadSingleStandaloneDeck(widgetId, force = false) {
    const container = $('widgets-deck');
    if (!container) return;

    try {
        state.forceFetch = force;
        const url = `/api/dashboard/widgets/${encodeURIComponent(widgetId)}` + (force ? '?force=true' : '');
        const res = await apiFetch(url);
        state.forceFetch = false;

        if (!res.ok) {
            container.innerHTML = `<div class="deck-placeholder">Виджет «${esc(widgetId)}» не найден.</div>`;
            return;
        }

        const widget = await res.json();
        if (!widget || !widget.card) {
            container.innerHTML = `<div class="deck-placeholder">Виджет «${esc(widgetId)}» не содержит карточки.</div>`;
            return;
        }

        container.innerHTML = '';
        const size = widget.size || 'standard';
        const widgetWrapper = document.createElement('div');
        widgetWrapper.className = `widget-item size-${size}`;
        widgetWrapper.dataset.widgetId = widget.id;
        widgetWrapper.dataset.size = size;

        const head = document.createElement('div');
        head.className = 'widget-head';
        const titleSpan = document.createElement('span');
        titleSpan.className = 'widget-title';
        titleSpan.textContent = widget.title || widget.id;
        const refreshBtn = document.createElement('button');
        refreshBtn.type = 'button';
        refreshBtn.className = 'btn icon widget-refresh';
        refreshBtn.dataset.widgetRefresh = widget.id;
        refreshBtn.title = 'Обновить';
        refreshBtn.textContent = '↻';
        head.appendChild(titleSpan);
        head.appendChild(refreshBtn);

        const cardEl = renderAdaptiveCard(widget.card, widget.data || {});
        widgetWrapper.appendChild(head);
        widgetWrapper.appendChild(cardEl);
        container.appendChild(widgetWrapper);

        setServerStatus('на связи', 'up');
    } catch (err) {
        if (err.message && err.message.includes('401')) return;
        setServerStatus('ошибка виджета', 'down');
    }
}

async function loadWidgetsDeck(force = false) {
    const container = $('widgets-deck');
    if (!container) return;

    if (state.standaloneWidgetId) {
        await loadSingleStandaloneDeck(state.standaloneWidgetId, force);
        return;
    }

    try {
        state.forceFetch = force;
        const url = '/api/dashboard/widgets' + (force ? '?force=true' : '');
        const res = await apiFetch(url);
        state.forceFetch = false;

        if (!res.ok) return;

        const json = await res.json();
        const widgets = json.widgets || [];
        if (widgets.length === 0) {
            container.innerHTML = '<div class="deck-placeholder">Нет активных виджетов.</div>';
            return;
        }

        container.innerHTML = '';
        for (const widget of widgets) {
            if (widget.card) {
                const size = widget.size || 'standard';
                const widgetWrapper = document.createElement('div');
                widgetWrapper.className = `widget-item size-${size}`;
                widgetWrapper.dataset.widgetId = widget.id;
                widgetWrapper.dataset.size = size;

                const head = document.createElement('div');
                head.className = 'widget-head';
                const titleSpan = document.createElement('span');
                titleSpan.className = 'widget-title';
                titleSpan.textContent = widget.title || '';
                const refreshBtn = document.createElement('button');
                refreshBtn.type = 'button';
                refreshBtn.className = 'btn icon widget-refresh';
                refreshBtn.dataset.widgetRefresh = widget.id;
                refreshBtn.title = 'Обновить';
                refreshBtn.textContent = '↻';
                head.appendChild(titleSpan);
                head.appendChild(refreshBtn);

                const cardEl = renderAdaptiveCard(widget.card, widget.data || {});
                widgetWrapper.appendChild(head);
                widgetWrapper.appendChild(cardEl);
                container.appendChild(widgetWrapper);
            }
        }
        setServerStatus('на связи', 'up');
    } catch (err) {
        if (err.message && err.message.includes('401')) return;
        setServerStatus('ошибка виджетов', 'down');
    }
}

async function loadSingleWidget(widgetId, force = true) {
    const wrapper = document.querySelector(`.widget-item[data-widget-id="${widgetId}"]`);
    if (!wrapper) return;

    try {
        const url = `/api/dashboard/widgets/${encodeURIComponent(widgetId)}` + (force ? '?force=true' : '');
        const res = await apiFetch(url);
        if (!res.ok) return;
        const widget = await res.json();
        if (widget && widget.card) {
            const oldCard = wrapper.querySelector('.ac-card');
            const newCard = renderAdaptiveCard(widget.card, widget.data || {});
            if (oldCard) {
                wrapper.replaceChild(newCard, oldCard);
            } else {
                wrapper.appendChild(newCard);
            }
        }
    } catch (err) {
        showBanner('Не удалось обновить виджет: ' + err.message, true);
    }
}

/* ---------- модальное окно деталей задачи ---------- */

function formatStatus(status) {
    switch (status) {
        case 'new': return 'К выполнению';
        case 'in_progress': return 'В работе';
        case 'needs_review': return 'На проверке';
        case 'done': return 'Готово';
        case 'cancelled': return 'Отменена';
        default: return status || '—';
    }
}

function closeTaskModal() {
    const modal = $('task-modal');
    if (modal) {
        modal.hidden = true;
    }
}

function openTaskModal(task) {
    if (!task) return;
    const modal = $('task-modal');
    const titleEl = $('modal-task-title');
    const bodyEl = $('modal-task-body');
    const actionsEl = $('modal-task-actions');
    if (!modal || !titleEl || !bodyEl || !actionsEl) return;

    titleEl.textContent = task.title || 'Задача';
    bodyEl.innerHTML = '';
    actionsEl.innerHTML = '';

    // Текст задачи (голос / исходный ввод)
    if (task.rawText) {
        const rawSec = document.createElement('div');
        const rawTitle = document.createElement('div');
        rawTitle.className = 'modal-section-title';
        rawTitle.textContent = 'Текст задачи / исходный ввод';
        const rawBox = document.createElement('div');
        rawBox.className = 'modal-raw-text';
        rawBox.textContent = task.rawText;
        rawSec.appendChild(rawTitle);
        rawSec.appendChild(rawBox);
        bodyEl.appendChild(rawSec);
    }

    // Метаданные: статус, даты, источник, подзадачи, приоритет
    const metaGrid = document.createElement('div');
    metaGrid.className = 'modal-meta-grid';
    const rows = [
        ['Статус', formatStatus(task.status)],
        ['ID', task.id || '—'],
        ['Источник', task.source || '—'],
        ['Приоритет', task.priority !== undefined ? String(task.priority) : '—'],
    ];

    if (task.subtasksCount > 0) {
        rows.push(['Подзадачи', `${task.subtasksDoneCount || 0} из ${task.subtasksCount}`]);
    }

    if (task.createdAt) {
        try {
            rows.push(['Создана', new Date(task.createdAt).toLocaleString('ru-RU')]);
        } catch {
            rows.push(['Создана', task.createdAt]);
        }
    }

    if (task.updatedAt) {
        try {
            rows.push(['Обновлена', new Date(task.updatedAt).toLocaleString('ru-RU')]);
        } catch {
            rows.push(['Обновлена', task.updatedAt]);
        }
    }

    for (const [lbl, val] of rows) {
        const l = document.createElement('span');
        l.className = 'modal-meta-label';
        l.textContent = lbl;
        const v = document.createElement('span');
        v.className = 'modal-meta-val';
        v.textContent = val;
        metaGrid.appendChild(l);
        metaGrid.appendChild(v);
    }
    bodyEl.appendChild(metaGrid);

    // Теги
    if (Array.isArray(task.tags) && task.tags.length > 0) {
        const tagsSec = document.createElement('div');
        const tagsTitle = document.createElement('div');
        tagsTitle.className = 'modal-section-title';
        tagsTitle.textContent = 'Теги';
        const tagsList = document.createElement('div');
        tagsList.className = 'modal-tags';
        for (const t of task.tags) {
            const pill = document.createElement('span');
            pill.className = 'modal-tag';
            pill.textContent = '#' + t;
            tagsList.appendChild(pill);
        }
        tagsSec.appendChild(tagsTitle);
        tagsSec.appendChild(tagsList);
        bodyEl.appendChild(tagsSec);
    }

    // Кнопки действий
    function addModalBtn(label, extraClass, onClick) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn' + (extraClass ? ' ' + extraClass : '');
        b.textContent = label;
        b.addEventListener('click', async () => {
            try {
                b.disabled = true;
                await onClick();
                closeTaskModal();
                await loadWidgetsDeck(true);
            } catch (err) {
                showBanner('Ошибка: ' + err.message, true);
                b.disabled = false;
            }
        });
        actionsEl.appendChild(b);
    }

    const st = task.status;
    if (st !== 'in_progress' && st !== 'done') {
        addModalBtn('▶ В работу', '', () => command('patch_task', { taskId: task.id, status: 'in_progress' }));
    }
    if (st !== 'needs_review' && st !== 'done') {
        addModalBtn('На проверку', '', () => command('patch_task', { taskId: task.id, status: 'needs_review' }));
    }
    if (st !== 'done') {
        addModalBtn('✔ Готово', '', () => command('complete_task', { taskId: task.id }));
    }
    if (st !== 'cancelled' && st !== 'done') {
        addModalBtn('✕ Отменить', '', () => command('patch_task', { taskId: task.id, status: 'cancelled' }));
    }
    addModalBtn('🗑 Удалить', '', () => command('delete_task_cascade', { taskId: task.id }));
    addModalBtn('Закрыть', '', () => closeTaskModal());

    modal.hidden = false;
}

/* ---------- инициализация и события ---------- */

function initEvents() {
    const saveBtn = $('save-token');
    if (saveBtn) {
        saveBtn.addEventListener('click', saveToken);
    }

    const tokenInput = $('token');
    if (tokenInput) {
        tokenInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') saveToken();
        });
    }

    const refreshBtn = $('refresh');
    if (refreshBtn) {
        refreshBtn.addEventListener('click', () => loadWidgetsDeck(true));
    }

    const deck = $('widgets-deck');
    if (deck) {
        deck.addEventListener('click', (e) => {
            const btn = e.target && e.target.closest && e.target.closest('[data-widget-refresh]');
            if (btn) {
                if (e && typeof e.preventDefault === 'function') e.preventDefault();
                const widgetId = btn.dataset.widgetRefresh;
                loadSingleWidget(widgetId, true);
            }
        });
    }

    const modalClose = $('modal-close');
    if (modalClose) {
        modalClose.addEventListener('click', closeTaskModal);
    }

    const modal = $('task-modal');
    if (modal) {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeTaskModal();
        });
    }

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeTaskModal();
    });
}

function startPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return;
        if (state.standaloneWidgetId) {
            loadSingleWidget(state.standaloneWidgetId, false);
        } else {
            loadWidgetsDeck(false);
        }
    }, 10000);
    if (state.pollTimer && typeof state.pollTimer.unref === 'function') {
        state.pollTimer.unref();
    }
}

function detectStandaloneMode() {
    try {
        if (typeof window !== 'undefined' && window.location) {
            const params = new URLSearchParams(window.location.search);
            let singleId = params.get('widget');
            if (!singleId && window.location.pathname) {
                const match = window.location.pathname.match(/^\/(?:widget|embed)\/(.+)$/);
                if (match) {
                    singleId = decodeURIComponent(match[1]);
                }
            }
            if (singleId) {
                state.standaloneWidgetId = singleId;
                if (typeof document !== 'undefined' && document.body) {
                    document.body.classList.add('standalone-tile');
                }
            }
        }
    } catch {}
}

function init() {
    detectStandaloneMode();
    initToken();
    initEvents();
    checkHealth();
    loadWidgetsDeck(false);
    startPolling();
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
}

// Экспорт для тестового окружения
const app = {
    state,
    $,
    esc,
    showBanner,
    setServerStatus,
    apiFetch,
    command,
    resolvePath,
    evalCondition,
    evalTemplate,
    renderAdaptiveCard,
    renderElements,
    renderElement,
    renderAction,
    handleActionExecute,
    loadWidgetsDeck,
    loadSingleWidget,
    openTaskModal,
    closeTaskModal,
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = app;
}
if (typeof window !== 'undefined') {
    window.app = app;
}
})();
