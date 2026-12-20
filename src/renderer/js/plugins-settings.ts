// 设置页「05 · 插件与扩展」管理控制器（随 settings.js 懒加载，不影响冷启动）。
import { t } from '../../shared/i18n.js';
import type {
  PluginIpcResult,
  PluginRuntimeStatus,
  PluginSummary,
  SerializedPluginError,
} from '../../shared/types.js';
import type {
  AuthAccount,
  ConfigFieldSchema,
  PluginManifest,
  PluginPermissions,
  QrLoginPollResult,
  QrLoginStartResult,
} from '../../../packages/dreamisle-plugin-sdk/dist/index.js';
import { state } from './state.js';
import { escapeHtml, showSyncToast } from './helpers.js';

type SubpanelMode = 'config' | 'auth' | 'logs';
type SafeLogLevel = 'info' | 'warn' | 'error' | 'debug';

interface PluginAuthMeta {
  supported?: boolean;
  hasQr?: boolean;
  hasForm?: boolean;
  formFields?: ConfigFieldSchema[];
}

type RuntimePluginSummary = PluginSummary & {
  manifest?: PluginManifest | null;
  lastError?: string | null;
  authMeta?: PluginAuthMeta;
};

interface PluginUiConfigData {
  values?: Record<string, unknown>;
  secretSet?: Record<string, boolean>;
}

interface PluginInstallResponseData {
  installed?: PluginManifest;
  plugins?: PluginSummary[];
}

interface PluginLogItem {
  ts?: number;
  level?: string;
  message: string;
  meta?: string;
}

interface ActiveQrSession {
  pluginId: string;
  key: string;
  timer: ReturnType<typeof setInterval>;
}

interface PreservedSubpanel {
  mode: 'config' | 'auth';
  el: HTMLElement;
}

interface PendingSubpanelLoad {
  plugin: RuntimePluginSummary;
  mode: SubpanelMode;
  sub: HTMLElement;
}

const QR_POLL_INTERVAL_MS = 2000;
const ALLOWED_PLUGIN_STATUSES = new Set<string>([
  'running',
  'starting',
  'stopped',
  'crashed',
  'invalid',
  'disabled',
]);
const ALLOWED_LOG_LEVELS = new Set<string>(['info', 'warn', 'error', 'debug']);
const SAFE_QR_DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=\s]+$/i;
const SAFE_QR_SVG_DATA_URL_RE = /^data:image\/svg\+xml;base64,([a-z0-9+/=\s]+)$/i;
const DANGEROUS_SVG_RE =
  /<\s*(?:script|foreignobject|iframe|object|embed|animate|set|use|image|style)\b|<!(?:doctype|entity)|\bon[a-z]+\s*=|javascript:|(?:xlink:)?href\s*=|url\s*\(/i;

function safePluginStatus(status: unknown): PluginRuntimeStatus {
  return typeof status === 'string' && ALLOWED_PLUGIN_STATUSES.has(status)
    ? (status as PluginRuntimeStatus)
    : 'stopped';
}

function safeLogLevel(level: unknown): SafeLogLevel {
  return typeof level === 'string' && ALLOWED_LOG_LEVELS.has(level)
    ? (level as SafeLogLevel)
    : 'info';
}

function sanitizeQrDataUrl(url: unknown): string {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 512 * 1024) return '';
  if (SAFE_QR_DATA_URL_RE.test(trimmed)) return trimmed;
  if (trimmed.length <= 64 * 1024) {
    const m = SAFE_QR_SVG_DATA_URL_RE.exec(trimmed);
    if (m) {
      try {
        const svg = atob(m[1].replace(/\s+/g, '')).trim();
        if (/^<svg[\s>]/i.test(svg) && /<\/svg>\s*$/i.test(svg) && !DANGEROUS_SVG_RE.test(svg)) {
          return trimmed;
        }
      } catch {}
    }
  }
  return '';
}

let bound = false;
// 记录每个插件当前展开的子面板：'config' | 'auth' | 'logs' | null
const expandedPanelByPlugin = new Map<string, SubpanelMode>();
// 卸载两段式确认计时器
const uninstallConfirmTimers = new Map<string, ReturnType<typeof setTimeout>>();
// 扫码登录轮询会话（一次最多一个活跃轮询，关闭面板或设置页时立即清理）
let activeQrSession: ActiveQrSession | null = null;
let qrFlowSeq = 0;
let subpanelEpoch = 0;
const subpanelSeqByPlugin = new Map<string, number>();
let pluginListRefreshSeq = 0;
// 记录上一次渲染的插件摘要，避免状态从 starting->running 过程中对子面板产生循环 IPC 反馈
let lastPluginStatusById = new Map<string, string>();

function nextPluginSubpanelSeq(pluginId: string): number {
  const next = (subpanelSeqByPlugin.get(pluginId) || 0) + 1;
  subpanelSeqByPlugin.set(pluginId, next);
  return next;
}

function isSubpanelCurrent(
  pluginId: string,
  seq: number,
  epoch: number,
  container: HTMLElement | null
): boolean {
  return (
    epoch === subpanelEpoch &&
    seq === subpanelSeqByPlugin.get(pluginId) &&
    Boolean(container && container.isConnected) &&
    isSettingsOverlayOpen()
  );
}

function isSettingsOverlayOpen(): boolean {
  const overlay = getEl('settingsOverlay');
  return Boolean(overlay && overlay.classList.contains('open'));
}

function notifyPluginDataChanged(pluginId: string): void {
  window.dispatchEvent(new CustomEvent('dreamisle:plugin-data-changed', { detail: { pluginId } }));
}

function getEl<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function setSwitch(el: HTMLElement | null, on: boolean): void {
  if (!el) return;
  el.classList.toggle('active', !!on);
  el.setAttribute('aria-checked', String(!!on));
}

function formatErrorMessage(err: unknown): string {
  if (!err) return t('plugins.err.INTERNAL_ERROR');
  const errObj = err as Partial<SerializedPluginError>;
  const code = errObj.code || '';
  if (code) {
    const key = `plugins.err.${code}`;
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return errObj.message || String(err);
}

function stopQrPolling(): void {
  qrFlowSeq++;
  if (!activeQrSession) return;
  clearInterval(activeQrSession.timer);
  activeQrSession = null;
}

function closeAllPluginSelects(except: Element | null = null): void {
  document.querySelectorAll('.plugin-select.open').forEach((el) => {
    if (el !== except) {
      el.classList.remove('open');
      const btn = el.querySelector('.plugin-select-btn');
      if (btn) btn.setAttribute('aria-expanded', 'false');
    }
  });
}

export function cleanupPluginSettingsOnClose(): void {
  subpanelEpoch++;
  pluginListRefreshSeq++;
  stopQrPolling();
  closeAllPluginSelects();
  for (const timer of uninstallConfirmTimers.values()) clearTimeout(timer);
  uninstallConfirmTimers.clear();
}

function buildPermissionsHtml(manifest: Partial<PluginManifest> | null | undefined): string {
  const perms: PluginPermissions = manifest?.permissions || {};
  const parts: string[] = [];
  if (Array.isArray(perms.network) && perms.network.length > 0) {
    parts.push(escapeHtml(t('plugins.permNetwork', { hosts: perms.network.join(', ') })));
  }
  if (perms.allowLocalNetwork) {
    parts.push(`<span class="plugin-perm-risk">${escapeHtml(t('plugins.permLocalNet'))}</span>`);
  }
  if (perms.allowInsecureHttp) {
    parts.push(
      `<span class="plugin-perm-risk">${escapeHtml(t('plugins.permInsecureHttp'))}</span>`
    );
  }
  if (perms.secrets) parts.push(escapeHtml(t('plugins.permSecrets')));
  if (perms.playerRead) parts.push(escapeHtml(t('plugins.permPlayerRead')));
  if (perms.playerControl) parts.push(escapeHtml(t('plugins.permPlayerControl')));
  if (perms.queueWrite) parts.push(escapeHtml(t('plugins.permQueueWrite')));
  if (perms.libraryRead) parts.push(escapeHtml(t('plugins.permLibraryRead')));
  if (perms.playlistsRead) parts.push(escapeHtml(t('plugins.permPlaylistsRead')));
  if (perms.playlistsWrite) parts.push(escapeHtml(t('plugins.permPlaylistsWrite')));
  if (perms.ui) parts.push(escapeHtml(t('plugins.permUi')));
  if (perms.files) parts.push(escapeHtml(t('plugins.permFiles')));
  if (parts.length === 0) parts.push(escapeHtml(t('plugins.permNone')));
  return parts.join(' · ');
}

function renderPluginsSummary(plugins: readonly RuntimePluginSummary[]): void {
  const summaryEl = getEl('pluginsSummary');
  if (!summaryEl) return;
  const total = plugins.length;
  const enabled = plugins.filter((p) => p.enabled && !p.invalid).length;
  summaryEl.textContent = t('settings.pluginsCount', { enabled, total });
}

function renderPluginList(rawPlugins: PluginSummary[] = state.plugins || []): void {
  const plugins = rawPlugins as RuntimePluginSummary[];
  const listEl = getEl('pluginsList');
  const emptyEl = getEl('pluginsEmpty');
  if (!listEl) return;

  lastPluginStatusById = new Map(plugins.map((p) => [p.id, p.status]));
  renderPluginsSummary(plugins);

  // 收集当前已经展开的 config / auth 子面板，刷新列表时原地保留用户输入与扫码轮询
  const preservedSubpanels = new Map<string, PreservedSubpanel>();
  for (const cardEl of listEl.querySelectorAll<HTMLElement>('.plugin-card')) {
    const pid = cardEl.dataset.pluginId;
    const subEl = cardEl.querySelector<HTMLElement>('.plugin-subpanel');
    const mountedMode = subEl?.dataset?.subpanelMode || '';
    if (pid && subEl && (mountedMode === 'config' || mountedMode === 'auth')) {
      preservedSubpanels.set(pid, { mode: mountedMode, el: subEl });
    }
  }

  const pluginById = new Map(plugins.map((p) => [p.id, p]));
  // 清理已不存在或失去 config / auth 能力的展开子面板（如插件崩溃/停用），避免残留无法关闭的孤儿面板
  for (const [pid, mode] of Array.from(expandedPanelByPlugin.entries())) {
    const plugin = pluginById.get(pid);
    if (!plugin || plugin.invalid) {
      if (activeQrSession?.pluginId === pid) stopQrPolling();
      expandedPanelByPlugin.delete(pid);
      preservedSubpanels.delete(pid);
      continue;
    }
    const hasConfig =
      Array.isArray(plugin.manifest?.configSchema) && plugin.manifest.configSchema.length > 0;
    const hasAuth = Boolean(
      plugin.authMeta?.supported && plugin.enabled && plugin.status === 'running'
    );
    if ((mode === 'auth' && !hasAuth) || (mode === 'config' && !hasConfig)) {
      if (activeQrSession?.pluginId === pid) stopQrPolling();
      expandedPanelByPlugin.delete(pid);
      preservedSubpanels.delete(pid);
    }
  }

  if (plugins.length === 0) {
    stopQrPolling();
    listEl.replaceChildren();
    if (emptyEl) emptyEl.hidden = false;
    return;
  }
  if (emptyEl) emptyEl.hidden = true;

  const toPopulate: PendingSubpanelLoad[] = [];
  const frag = document.createDocumentFragment();
  for (const plugin of plugins) {
    const card = buildPluginCard(plugin);
    const activeSub = expandedPanelByPlugin.get(plugin.id) || null;
    const preserved = preservedSubpanels.get(plugin.id);
    if (activeSub && preserved && preserved.mode === activeSub) {
      const placeholder = card.querySelector('.plugin-subpanel');
      if (placeholder) {
        preserved.el.hidden = false;
        placeholder.replaceWith(preserved.el);
      }
    } else if (activeSub) {
      const sub = card.querySelector<HTMLElement>('.plugin-subpanel');
      if (sub) toPopulate.push({ plugin, mode: activeSub, sub });
    }
    frag.appendChild(card);
  }
  listEl.replaceChildren(frag);

  // 仅对未保留（新建或日志类）的展开子面板重新加载内容
  for (const { plugin, mode, sub } of toPopulate) {
    populateSubpanel(plugin, mode, sub);
  }
}

function buildPluginCard(plugin: RuntimePluginSummary): HTMLDivElement {
  const card = document.createElement('div');
  card.className = `plugin-card${plugin.invalid ? ' is-invalid' : ''}${plugin.enabled ? ' is-enabled' : ''}`;
  card.dataset.pluginId = plugin.id;

  const manifest: Partial<PluginManifest> = plugin.manifest || {
    id: plugin.id,
    name: plugin.id,
    version: '?',
    capabilities: [],
    configSchema: [],
  };

  const normalizedStatus = safePluginStatus(plugin.status);
  const statusKey = `plugins.status.${normalizedStatus}`;
  const statusLabel = t(statusKey);
  const capsHtml = (manifest.capabilities || [])
    .map((cap) => `<span class="plugin-cap-pill">${escapeHtml(t(`plugins.cap.${cap}`))}</span>`)
    .join('');

  const activeSub = expandedPanelByPlugin.get(plugin.id) || null;
  const hasConfig = Array.isArray(manifest.configSchema) && manifest.configSchema.length > 0;
  const hasAuth = Boolean(
    plugin.authMeta?.supported && plugin.enabled && plugin.status === 'running'
  );
  const pluginCommands =
    plugin.enabled && plugin.status === 'running'
      ? (state.pluginContributions?.commands || []).filter((c) => c.pluginId === plugin.id)
      : [];
  const commandsHtml = pluginCommands
    .map(
      (cmd) =>
        `<button type="button" class="plugin-action-btn plugin-cmd-btn" data-role="run-command" data-command-id="${escapeHtml(cmd.id)}"${
          cmd.description ? ` title="${escapeHtml(cmd.description)}"` : ''
        }>${escapeHtml(cmd.label)}</button>`
    )
    .join('');

  card.innerHTML = `
    <div class="plugin-card-head">
      <div class="plugin-card-title-wrap">
        <div class="plugin-card-title-row">
          <span class="plugin-card-name">${escapeHtml(manifest.name || plugin.id)}</span>
          <span class="plugin-card-ver">v${escapeHtml(manifest.version || '0.0.0')}</span>
          <span class="plugin-status-pill is-${normalizedStatus}">${escapeHtml(statusLabel)}</span>
        </div>
        <div class="plugin-card-sub">
          ${manifest.author ? `<span class="plugin-card-author">${escapeHtml(manifest.author)}</span>` : ''}
          ${capsHtml}
        </div>
      </div>
      <button
        type="button"
        class="settings-switch plugin-enable-switch${plugin.enabled ? ' active' : ''}"
        role="switch"
        aria-checked="${plugin.enabled ? 'true' : 'false'}"
        title="${escapeHtml(t('plugins.enable'))}"
        data-role="toggle-enable"
        ${plugin.invalid ? 'disabled' : ''}
      ></button>
    </div>
    ${manifest.description ? `<p class="plugin-card-desc">${escapeHtml(manifest.description)}</p>` : ''}
    ${plugin.lastError ? `<p class="plugin-card-error">${escapeHtml(plugin.lastError)}</p>` : ''}
    <div class="plugin-card-perms">${buildPermissionsHtml(manifest)}</div>
    <div class="plugin-card-actions">
      ${commandsHtml}
      ${
        hasConfig && !plugin.invalid
          ? `<button type="button" class="plugin-action-btn${activeSub === 'config' ? ' active' : ''}" data-role="panel-config">${escapeHtml(t('plugins.config'))}</button>`
          : ''
      }
      ${
        hasAuth
          ? `<button type="button" class="plugin-action-btn${activeSub === 'auth' ? ' active' : ''}" data-role="panel-auth">${escapeHtml(t('plugins.auth'))}</button>`
          : ''
      }
      ${
        !plugin.invalid
          ? `<button type="button" class="plugin-action-btn${activeSub === 'logs' ? ' active' : ''}" data-role="panel-logs">${escapeHtml(t('plugins.logs'))}</button>`
          : ''
      }
      ${
        plugin.enabled && !plugin.invalid
          ? `<button type="button" class="plugin-action-btn" data-role="restart"${
              plugin.status === 'starting' ? ' disabled' : ''
            }>${escapeHtml(t('plugins.restart'))}</button>`
          : ''
      }
      <button type="button" class="plugin-action-btn danger" data-role="uninstall">${escapeHtml(t('plugins.uninstall'))}</button>
    </div>
    <div class="plugin-subpanel" ${activeSub ? '' : 'hidden'}></div>
  `;

  return card;
}

async function populateSubpanel(
  plugin: RuntimePluginSummary,
  mode: SubpanelMode,
  container: HTMLElement
): Promise<void> {
  const seq = nextPluginSubpanelSeq(plugin.id);
  const epoch = subpanelEpoch;
  container.hidden = false;
  container.dataset.subpanelMode = mode;
  container.innerHTML = `<div class="plugin-sub-loading">${escapeHtml(t('online.loading'))}</div>`;

  if (mode === 'config') {
    await renderConfigSubpanel(plugin, container, seq, epoch);
  } else if (mode === 'auth') {
    await renderAuthSubpanel(plugin, container, seq, epoch);
  } else if (mode === 'logs') {
    await renderLogsSubpanel(plugin, container, seq, epoch);
  }
}

async function renderConfigSubpanel(
  plugin: RuntimePluginSummary,
  container: HTMLElement,
  seq: number,
  epoch: number = subpanelEpoch
): Promise<void> {
  const schema = plugin.manifest?.configSchema || [];
  let data: PluginUiConfigData = { values: {}, secretSet: {} };
  try {
    data =
      ((await window.dreamApi.plugins.getConfig(plugin.id)) as unknown as PluginUiConfigData | null) ||
      data;
  } catch {}
  if (!isSubpanelCurrent(plugin.id, seq, epoch, container)) return;

  const form = document.createElement('form');
  form.className = 'plugin-config-form';
  const clearedSecrets = new Set<string>();
  const valuesMap = data.values || {};

  for (const field of schema) {
    const row = document.createElement('div');
    row.className = 'plugin-field-row';

    const labelEl = document.createElement('label');
    labelEl.className = 'plugin-field-label';
    labelEl.textContent = field.label || field.key;
    row.appendChild(labelEl);

    if (field.description) {
      const desc = document.createElement('div');
      desc.className = 'plugin-field-desc';
      desc.textContent = field.description;
      row.appendChild(desc);
    }

    const curVal = Object.hasOwn(valuesMap, field.key) ? valuesMap[field.key] : field.default;

    if (field.type === 'boolean') {
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = `settings-switch${curVal ? ' active' : ''}`;
      sw.setAttribute('role', 'switch');
      sw.setAttribute('aria-checked', String(Boolean(curVal)));
      sw.dataset.fieldKey = field.key;
      sw.dataset.fieldType = 'boolean';
      sw.onclick = () => {
        const next = sw.getAttribute('aria-checked') !== 'true';
        setSwitch(sw, next);
      };
      row.classList.add('is-inline');
      row.appendChild(sw);
    } else if (field.type === 'select') {
      const options = Array.isArray(field.options) ? field.options : [];
      const initialOpt =
        options.find((opt) => String(opt.value) === String(curVal ?? '')) || options[0] || null;
      const initialVal = initialOpt ? String(initialOpt.value) : '';
      const initialLabel = initialOpt ? initialOpt.label : '';

      const wrap = document.createElement('div');
      wrap.className = 'plugin-select';
      wrap.dataset.fieldKey = field.key;
      wrap.dataset.fieldType = 'select';
      wrap.dataset.value = initialVal;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'plugin-select-btn';
      btn.setAttribute('aria-haspopup', 'listbox');
      btn.setAttribute('aria-expanded', 'false');
      btn.innerHTML = `<span class="plugin-select-value">${escapeHtml(initialLabel)}</span>
        <svg class="plugin-select-arrow" width="10" height="6" viewBox="0 0 10 6" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M1 1l4 4 4-4"></path>
        </svg>`;

      const list = document.createElement('ul');
      list.className = 'plugin-select-list';
      list.setAttribute('role', 'listbox');

      for (const opt of options) {
        const li = document.createElement('li');
        li.className = `plugin-select-option${String(opt.value) === initialVal ? ' selected' : ''}`;
        li.setAttribute('role', 'option');
        li.setAttribute('aria-selected', String(String(opt.value) === initialVal));
        li.dataset.value = String(opt.value);
        li.textContent = opt.label;
        li.addEventListener('click', (ev: MouseEvent) => {
          ev.stopPropagation();
          wrap.dataset.value = String(opt.value);
          const valSpan = btn.querySelector('.plugin-select-value');
          if (valSpan) valSpan.textContent = opt.label;
          list.querySelectorAll('.plugin-select-option').forEach((item) => {
            const sel = item === li;
            item.classList.toggle('selected', sel);
            item.setAttribute('aria-selected', String(sel));
          });
          wrap.classList.remove('open');
          btn.setAttribute('aria-expanded', 'false');
        });
        list.appendChild(li);
      }

      btn.addEventListener('click', (ev: MouseEvent) => {
        ev.stopPropagation();
        const willOpen = !wrap.classList.contains('open');
        closeAllPluginSelects(willOpen ? wrap : null);
        wrap.classList.toggle('open', willOpen);
        btn.setAttribute('aria-expanded', String(willOpen));
        if (willOpen) {
          requestAnimationFrame(() => {
            const scroller = getEl('settingsScroll');
            if (!scroller) return;
            const overflow =
              list.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom;
            if (overflow > 0) {
              scroller.scrollTo({
                top: scroller.scrollTop + overflow + 14,
                behavior: 'smooth',
              });
            }
          });
        }
      });

      wrap.appendChild(btn);
      wrap.appendChild(list);
      row.appendChild(wrap);
    } else if (field.type === 'textarea') {
      const ta = document.createElement('textarea');
      ta.className = 'plugin-field-input';
      ta.rows = 3;
      ta.dataset.fieldKey = field.key;
      ta.dataset.fieldType = 'textarea';
      ta.placeholder = field.placeholder || '';
      ta.value = typeof curVal === 'string' ? curVal : '';
      row.appendChild(ta);
    } else {
      const wrap = document.createElement('div');
      wrap.className = 'plugin-field-input-wrap';
      const input = document.createElement('input');
      input.className = 'plugin-field-input';
      input.type =
        field.type === 'password' || field.secret
          ? 'password'
          : field.type === 'number'
            ? 'number'
            : 'text';
      input.dataset.fieldKey = field.key;
      input.dataset.fieldType = field.type;
      if (field.secret) input.dataset.fieldSecret = '1';
      if (field.min !== undefined) input.min = String(field.min);
      if (field.max !== undefined) input.max = String(field.max);
      if (field.step !== undefined) input.step = String(field.step);

      if (field.secret) {
        input.placeholder = data.secretSet?.[field.key]
          ? t('plugins.secretPlaceholder')
          : field.placeholder || '';
        input.value = '';
      } else {
        input.placeholder = field.placeholder || '';
        input.value = curVal !== undefined && curVal !== null ? String(curVal) : '';
      }
      wrap.appendChild(input);

      if (field.secret && data.secretSet?.[field.key]) {
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'plugin-action-btn';
        clearBtn.textContent = t('plugins.clearSecret');
        clearBtn.onclick = () => {
          clearedSecrets.add(field.key);
          input.value = '';
          input.placeholder = field.placeholder || '';
          clearBtn.remove();
        };
        wrap.appendChild(clearBtn);
      }
      row.appendChild(wrap);
    }

    form.appendChild(row);
  }

  const footer = document.createElement('div');
  footer.className = 'plugin-sub-footer';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'submit';
  saveBtn.className = 'settings-add-btn';
  saveBtn.textContent = t('plugins.saveConfig');
  footer.appendChild(saveBtn);
  form.appendChild(footer);

  form.addEventListener('submit', async (e: SubmitEvent) => {
    e.preventDefault();
    if (saveBtn.disabled) return;
    const payload: Record<string, unknown> = {};
    for (const key of clearedSecrets) payload[key] = null;

    form.querySelectorAll<HTMLElement>('[data-field-key]').forEach((el) => {
      const key = el.dataset.fieldKey;
      if (!key) return;
      const type = el.dataset.fieldType;
      const isSecret = el.dataset.fieldSecret === '1';
      if (type === 'boolean') {
        payload[key] = el.getAttribute('aria-checked') === 'true';
      } else if (type === 'select') {
        const fallbackVal =
          el instanceof HTMLInputElement ||
          el instanceof HTMLTextAreaElement ||
          el instanceof HTMLSelectElement
            ? el.value
            : undefined;
        payload[key] = el.dataset.value ?? fallbackVal ?? '';
      } else if (type === 'number') {
        const val = (el as HTMLInputElement).value;
        payload[key] = val === '' ? null : Number(val);
      } else if (isSecret) {
        const val = (el as HTMLInputElement).value;
        if (val.length > 0) payload[key] = val;
      } else {
        payload[key] = (el as HTMLInputElement | HTMLTextAreaElement).value;
      }
    });

    saveBtn.disabled = true;
    try {
      const res = await window.dreamApi.plugins.setConfig(plugin.id, payload);
      if (!res?.ok) {
        showSyncToast(
          t('plugins.actionFailed', { msg: formatErrorMessage(res && !res.ok ? res.error : undefined) })
        );
      } else {
        showSyncToast(t('plugins.configSaved'));
        notifyPluginDataChanged(plugin.id);
        if (isSubpanelCurrent(plugin.id, seq, epoch, container)) {
          await renderConfigSubpanel(plugin, container, seq, epoch);
        }
      }
    } catch (err) {
      showSyncToast(t('plugins.actionFailed', { msg: formatErrorMessage(err) }));
    } finally {
      saveBtn.disabled = false;
    }
  });

  container.replaceChildren(form);
}

async function renderAuthSubpanel(
  plugin: RuntimePluginSummary,
  container: HTMLElement,
  seq: number,
  epoch: number = subpanelEpoch
): Promise<void> {
  stopQrPolling();
  const wrap = document.createElement('div');
  wrap.className = 'plugin-auth-panel';

  // 插件尚未就绪时不发起 authGetAccount，避免重启过渡态触发多余启动请求
  if (plugin.status !== 'running') {
    const statusLine = document.createElement('div');
    statusLine.className = 'plugin-auth-status';
    statusLine.textContent = t(`plugins.status.${safePluginStatus(plugin.status)}`);
    wrap.appendChild(statusLine);
    container.replaceChildren(wrap);
    return;
  }

  let accRes: PluginIpcResult<AuthAccount | null> | null = null;
  try {
    accRes = (await window.dreamApi.plugins.authGetAccount(
      plugin.id
    )) as unknown as PluginIpcResult<AuthAccount | null>;
  } catch (err) {
    if (!isSubpanelCurrent(plugin.id, seq, epoch, container)) return;
    const errEl = document.createElement('div');
    errEl.className = 'plugin-card-error';
    errEl.textContent = formatErrorMessage(err);
    wrap.appendChild(errEl);
    container.replaceChildren(wrap);
    return;
  }
  if (!isSubpanelCurrent(plugin.id, seq, epoch, container)) return;
  const account = accRes?.ok ? accRes.data : null;

  if (account?.loggedIn) {
    const info = document.createElement('div');
    info.className = 'plugin-auth-account';
    info.innerHTML = `
      <div class="plugin-auth-account-copy">
        <span class="plugin-auth-name">${escapeHtml(
          t('plugins.authLoggedIn', { name: account.displayName || 'User' })
        )}</span>
        ${account.badge ? `<span class="plugin-cap-pill">${escapeHtml(account.badge)}</span>` : ''}
      </div>
      <button type="button" class="plugin-action-btn danger" data-role="auth-logout">${escapeHtml(
        t('plugins.authLogout')
      )}</button>
    `;
    const logoutBtn = info.querySelector<HTMLButtonElement>('[data-role="auth-logout"]');
    if (logoutBtn) {
      logoutBtn.onclick = async () => {
        if (logoutBtn.disabled) return;
        logoutBtn.disabled = true;
        try {
          const res = await window.dreamApi.plugins.authLogout(plugin.id);
          if (res?.ok) {
            showSyncToast(t('plugins.authLogoutSuccess'));
            notifyPluginDataChanged(plugin.id);
            if (isSubpanelCurrent(plugin.id, seq, epoch, container)) {
              await renderAuthSubpanel(plugin, container, seq, epoch);
            }
          } else {
            showSyncToast(
              t('plugins.actionFailed', {
                msg: formatErrorMessage(res && !res.ok ? res.error : undefined),
              })
            );
          }
        } catch (err) {
          showSyncToast(t('plugins.actionFailed', { msg: formatErrorMessage(err) }));
        } finally {
          logoutBtn.disabled = false;
        }
      };
    }
    wrap.appendChild(info);
    container.replaceChildren(wrap);
    return;
  }

  const statusLine = document.createElement('div');
  statusLine.className = 'plugin-auth-status';
  statusLine.textContent = t('plugins.authNotLoggedIn');
  wrap.appendChild(statusLine);

  const authMeta: PluginAuthMeta = plugin.authMeta || {};

  // 扫码登录区
  if (authMeta.hasQr) {
    const qrSection = document.createElement('div');
    qrSection.className = 'plugin-auth-qr-box';

    const startQrBtn = document.createElement('button');
    startQrBtn.type = 'button';
    startQrBtn.className = 'plugin-action-btn';
    startQrBtn.textContent = t('plugins.authQrLogin');

    const qrBody = document.createElement('div');
    qrBody.className = 'plugin-auth-qr-stage';
    qrBody.hidden = true;

    const startQrFlow = async (): Promise<void> => {
      if (startQrBtn.disabled) return;
      stopQrPolling();
      const myQrSeq = ++qrFlowSeq;
      startQrBtn.disabled = true;
      qrBody.hidden = false;
      qrBody.innerHTML = `<div class="plugin-sub-loading">${escapeHtml(t('online.loading'))}</div>`;

      let res: PluginIpcResult<QrLoginStartResult> | null = null;
      try {
        res = (await window.dreamApi.plugins.authQrStart(
          plugin.id
        )) as unknown as PluginIpcResult<QrLoginStartResult>;
      } catch (err) {
        if (myQrSeq === qrFlowSeq && isSubpanelCurrent(plugin.id, seq, epoch, container)) {
          qrBody.innerHTML = `<div class="plugin-card-error">${escapeHtml(
            formatErrorMessage(err)
          )}</div>`;
          showSyncToast(t('plugins.actionFailed', { msg: formatErrorMessage(err) }));
        }
        return;
      } finally {
        startQrBtn.disabled = false;
      }

      // 等待二维码期间若关闭设置页、切走面板或重新发起扫码，必须放弃建立轮询防止僵尸定时器泄漏
      if (myQrSeq !== qrFlowSeq || !isSubpanelCurrent(plugin.id, seq, epoch, container)) {
        return;
      }
      if (!res?.ok || !res.data?.key) {
        qrBody.innerHTML = `<div class="plugin-card-error">${escapeHtml(
          formatErrorMessage(res && !res.ok ? res.error : undefined)
        )}</div>`;
        return;
      }

      const { key, qrDataUrl, qrText, tip } = res.data;
      const safeQrDataUrl = sanitizeQrDataUrl(qrDataUrl);
      qrBody.innerHTML = `
        ${
          safeQrDataUrl
            ? `<img class="plugin-qr-img" src="${escapeHtml(safeQrDataUrl)}" alt="QR Code" />`
            : ''
        }
        ${qrText && !safeQrDataUrl ? `<code class="plugin-qr-text">${escapeHtml(qrText)}</code>` : ''}
        <div class="plugin-qr-tip" data-role="qr-tip">${escapeHtml(
          tip || t('plugins.authQrWaiting')
        )}</div>
        <button type="button" class="plugin-action-btn" data-role="qr-retry" hidden>${escapeHtml(
          t('plugins.authQrRetry')
        )}</button>
      `;

      const tipEl = qrBody.querySelector<HTMLElement>('[data-role="qr-tip"]');
      const retryBtn = qrBody.querySelector<HTMLButtonElement>('[data-role="qr-retry"]');
      if (retryBtn) retryBtn.onclick = startQrFlow;

      let pollInFlight = false;
      const pollOnce = async (): Promise<void> => {
        if (pollInFlight) return;
        if (
          !activeQrSession ||
          activeQrSession.key !== key ||
          !isSubpanelCurrent(plugin.id, seq, epoch, container)
        ) {
          stopQrPolling();
          return;
        }
        pollInFlight = true;
        try {
          const pollRes = (await window.dreamApi.plugins.authQrPoll(
            plugin.id,
            key
          )) as unknown as PluginIpcResult<QrLoginPollResult>;
          if (
            !activeQrSession ||
            activeQrSession.key !== key ||
            !isSubpanelCurrent(plugin.id, seq, epoch, container)
          ) {
            return;
          }
          if (!pollRes?.ok) return;
          const { status, message } = pollRes.data || {};
          if (status === 'scanned') {
            if (tipEl) tipEl.textContent = message || t('plugins.authQrScanned');
          } else if (status === 'expired') {
            stopQrPolling();
            if (tipEl) tipEl.textContent = message || t('plugins.authQrExpired');
            if (retryBtn) retryBtn.hidden = false;
          } else if (status === 'confirmed') {
            stopQrPolling();
            showSyncToast(t('plugins.authLoginSuccess'));
            notifyPluginDataChanged(plugin.id);
            await renderAuthSubpanel(plugin, container, seq, epoch);
          }
        } catch (err) {
          if (activeQrSession?.key === key) {
            stopQrPolling();
            if (tipEl) tipEl.textContent = formatErrorMessage(err);
            if (retryBtn) retryBtn.hidden = false;
          }
        } finally {
          pollInFlight = false;
        }
      };

      const timer = setInterval(pollOnce, QR_POLL_INTERVAL_MS);
      activeQrSession = { pluginId: plugin.id, key, timer };
    };

    startQrBtn.onclick = startQrFlow;
    qrSection.appendChild(startQrBtn);
    qrSection.appendChild(qrBody);
    wrap.appendChild(qrSection);
  }

  // 表单凭据登录区
  if (authMeta.hasForm && Array.isArray(authMeta.formFields) && authMeta.formFields.length > 0) {
    const form = document.createElement('form');
    form.className = 'plugin-config-form plugin-auth-form';

    for (const field of authMeta.formFields) {
      const row = document.createElement('div');
      row.className = 'plugin-field-row';
      const label = document.createElement('label');
      label.className = 'plugin-field-label';
      label.textContent = field.label || field.key;
      row.appendChild(label);

      const input = document.createElement('input');
      input.className = 'plugin-field-input';
      input.type = field.type === 'password' ? 'password' : 'text';
      input.dataset.authKey = field.key;
      input.placeholder = field.placeholder || '';
      if (field.required) input.required = true;
      row.appendChild(input);
      form.appendChild(row);
    }

    const footer = document.createElement('div');
    footer.className = 'plugin-sub-footer';
    const submitBtn = document.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.className = 'settings-add-btn';
    submitBtn.textContent = t('plugins.authFormSubmit');
    footer.appendChild(submitBtn);
    form.appendChild(footer);

    form.addEventListener('submit', async (e: SubmitEvent) => {
      e.preventDefault();
      if (submitBtn.disabled) return;
      const values: Record<string, string> = {};
      form.querySelectorAll<HTMLInputElement>('[data-auth-key]').forEach((el) => {
        const authKey = el.dataset.authKey;
        if (authKey) values[authKey] = el.value;
      });
      submitBtn.disabled = true;
      try {
        const res = (await window.dreamApi.plugins.authFormSubmit(
          plugin.id,
          values
        )) as unknown as PluginIpcResult<AuthAccount>;
        if (res?.ok && res.data?.loggedIn) {
          showSyncToast(t('plugins.authLoginSuccess'));
          notifyPluginDataChanged(plugin.id);
          if (isSubpanelCurrent(plugin.id, seq, epoch, container)) {
            await renderAuthSubpanel(plugin, container, seq, epoch);
          }
        } else {
          showSyncToast(
            t('plugins.actionFailed', {
              msg: formatErrorMessage(res && !res.ok ? res.error : undefined),
            })
          );
        }
      } catch (err) {
        showSyncToast(t('plugins.actionFailed', { msg: formatErrorMessage(err) }));
      } finally {
        submitBtn.disabled = false;
      }
    });

    wrap.appendChild(form);
  }

  container.replaceChildren(wrap);
}

async function renderLogsSubpanel(
  plugin: RuntimePluginSummary,
  container: HTMLElement,
  seq: number,
  epoch: number = subpanelEpoch
): Promise<void> {
  let logs: PluginLogItem[] = [];
  try {
    logs = ((await window.dreamApi.plugins.getLogs(plugin.id)) as unknown as PluginLogItem[]) || [];
  } catch (err) {
    if (!isSubpanelCurrent(plugin.id, seq, epoch, container)) return;
    container.innerHTML = `<div class="plugin-card-error">${escapeHtml(
      formatErrorMessage(err)
    )}</div>`;
    return;
  }
  if (!isSubpanelCurrent(plugin.id, seq, epoch, container)) return;
  if (logs.length === 0) {
    container.innerHTML = `<div class="plugin-logs-empty">${escapeHtml(
      t('plugins.logsEmpty')
    )}</div>`;
    return;
  }

  const pre = document.createElement('div');
  pre.className = 'plugin-logs-list';
  const frag = document.createDocumentFragment();
  for (const entry of logs.slice(-50)) {
    const level = safeLogLevel(entry.level);
    const line = document.createElement('div');
    line.className = `plugin-log-line is-${level}`;
    const d = new Date(entry.ts || Date.now());
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const metaStr = entry.meta ? ` ${entry.meta}` : '';
    line.textContent = `[${hh}:${mm}:${ss}] [${level.toUpperCase()}] ${entry.message}${metaStr}`;
    frag.appendChild(line);
  }
  pre.appendChild(frag);
  container.replaceChildren(pre);
  pre.scrollTop = pre.scrollHeight;
}

export async function refreshPluginSettingsUi(): Promise<void> {
  if (!window.dreamApi.plugins) return;
  const seq = ++pluginListRefreshSeq;
  try {
    const plugins = await window.dreamApi.plugins.list();
    if (Array.isArray(plugins)) state.plugins = plugins;
  } catch {}
  if (seq !== pluginListRefreshSeq || !isSettingsOverlayOpen()) return;
  renderPluginList(state.plugins);
}

export function bindPluginSettingsEvents(): void {
  if (bound || !window.dreamApi.plugins) return;
  bound = true;

  document.addEventListener('click', (e: MouseEvent) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target?.closest('.plugin-select')) {
      closeAllPluginSelects();
    }
  });

  const btnInstallFolder = getEl<HTMLButtonElement>('btnPluginInstallFolder');
  if (btnInstallFolder) {
    btnInstallFolder.addEventListener('click', async () => {
      if (btnInstallFolder.disabled) return;
      btnInstallFolder.disabled = true;
      try {
        const res = (await window.dreamApi.plugins.installFolder()) as unknown as
          | PluginIpcResult<PluginInstallResponseData>
          | null;
        if (!res || ('canceled' in res && res.canceled)) return;
        if (res.ok && res.data?.installed) {
          if (Array.isArray(res.data.plugins)) state.plugins = res.data.plugins;
          showSyncToast(t('plugins.installedOk', { name: res.data.installed.name }));
          renderPluginList(state.plugins);
        } else {
          showSyncToast(
            t('plugins.actionFailed', { msg: formatErrorMessage(!res.ok ? res.error : undefined) })
          );
        }
      } catch (err) {
        showSyncToast(t('plugins.actionFailed', { msg: formatErrorMessage(err) }));
      } finally {
        btnInstallFolder.disabled = false;
      }
    });
  }

  const btnInstallZip = getEl<HTMLButtonElement>('btnPluginInstallZip');
  if (btnInstallZip) {
    btnInstallZip.addEventListener('click', async () => {
      if (btnInstallZip.disabled) return;
      btnInstallZip.disabled = true;
      try {
        const res = (await window.dreamApi.plugins.installZip()) as unknown as
          | PluginIpcResult<PluginInstallResponseData>
          | null;
        if (!res || ('canceled' in res && res.canceled)) return;
        if (res.ok && res.data?.installed) {
          if (Array.isArray(res.data.plugins)) state.plugins = res.data.plugins;
          showSyncToast(t('plugins.installedOk', { name: res.data.installed.name }));
          renderPluginList(state.plugins);
        } else {
          showSyncToast(
            t('plugins.actionFailed', { msg: formatErrorMessage(!res.ok ? res.error : undefined) })
          );
        }
      } catch (err) {
        showSyncToast(t('plugins.actionFailed', { msg: formatErrorMessage(err) }));
      } finally {
        btnInstallZip.disabled = false;
      }
    });
  }

  const btnOpenDir = getEl<HTMLButtonElement>('btnPluginOpenDir');
  if (btnOpenDir) {
    btnOpenDir.addEventListener('click', () => {
      window.dreamApi.plugins.openDir().catch(() => {});
    });
  }

  const btnRefresh = getEl<HTMLButtonElement>('btnPluginRefresh');
  if (btnRefresh) {
    btnRefresh.addEventListener('click', async () => {
      if (btnRefresh.disabled) return;
      btnRefresh.disabled = true;
      try {
        const list = await window.dreamApi.plugins.refresh();
        if (Array.isArray(list)) state.plugins = list;
        renderPluginList(state.plugins);
      } catch (err) {
        showSyncToast(t('plugins.actionFailed', { msg: formatErrorMessage(err) }));
      } finally {
        btnRefresh.disabled = false;
      }
    });
  }

  // 插件卡片事件委托
  const listEl = getEl('pluginsList');
  if (listEl) {
    listEl.addEventListener('click', async (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const btn = target?.closest<HTMLButtonElement>('[data-role]');
      const card = target?.closest<HTMLElement>('.plugin-card');
      if (!btn || !card) return;
      const pluginId = card.dataset.pluginId;
      if (!pluginId) return;
      const plugin = ((state.plugins || []) as RuntimePluginSummary[]).find(
        (p) => p.id === pluginId
      );
      if (!plugin) return;

      const role = btn.dataset.role;

      if (role === 'toggle-enable') {
        if (plugin.invalid || btn.disabled) return;
        const next = !plugin.enabled;
        btn.disabled = true;
        try {
          const res = (await window.dreamApi.plugins.setEnabled(
            pluginId,
            next
          )) as unknown as PluginIpcResult<PluginSummary[]>;
          if (!res?.ok) {
            showSyncToast(
              t('plugins.actionFailed', {
                msg: formatErrorMessage(res && !res.ok ? res.error : undefined),
              })
            );
          } else if (Array.isArray(res.data)) {
            state.plugins = res.data;
          }
          if (!next && expandedPanelByPlugin.get(pluginId) === 'auth') {
            stopQrPolling();
            expandedPanelByPlugin.delete(pluginId);
          }
          renderPluginList(state.plugins);
        } catch (err) {
          showSyncToast(t('plugins.actionFailed', { msg: formatErrorMessage(err) }));
        } finally {
          btn.disabled = false;
        }
        return;
      }

      if (role === 'restart') {
        if (btn.disabled) return;
        if (activeQrSession?.pluginId === pluginId) stopQrPolling();
        btn.disabled = true;
        try {
          const res = (await window.dreamApi.plugins.restart(
            pluginId
          )) as unknown as PluginIpcResult<PluginSummary[]>;
          if (res?.ok) {
            if (Array.isArray(res.data)) state.plugins = res.data;
            showSyncToast(t('plugins.restartedOk'));
          } else {
            showSyncToast(
              t('plugins.actionFailed', {
                msg: formatErrorMessage(res && !res.ok ? res.error : undefined),
              })
            );
          }
          renderPluginList(state.plugins);
        } catch (err) {
          showSyncToast(t('plugins.actionFailed', { msg: formatErrorMessage(err) }));
        } finally {
          btn.disabled = false;
        }
        return;
      }

      if (role === 'uninstall') {
        if (btn.disabled) return;
        if (btn.classList.contains('confirm-danger')) {
          const existingTimer = uninstallConfirmTimers.get(pluginId);
          if (existingTimer !== undefined) clearTimeout(existingTimer);
          uninstallConfirmTimers.delete(pluginId);
          expandedPanelByPlugin.delete(pluginId);
          nextPluginSubpanelSeq(pluginId);
          if (activeQrSession?.pluginId === pluginId) stopQrPolling();
          btn.disabled = true;
          try {
            const res = (await window.dreamApi.plugins.uninstall(
              pluginId
            )) as unknown as PluginIpcResult<PluginSummary[]>;
            if (res?.ok) {
              if (Array.isArray(res.data)) state.plugins = res.data;
              showSyncToast(t('plugins.uninstalledOk'));
            } else {
              showSyncToast(
                t('plugins.actionFailed', {
                  msg: formatErrorMessage(res && !res.ok ? res.error : undefined),
                })
              );
            }
            renderPluginList(state.plugins);
          } catch (err) {
            showSyncToast(t('plugins.actionFailed', { msg: formatErrorMessage(err) }));
          } finally {
            btn.disabled = false;
          }
        } else {
          btn.classList.add('confirm-danger');
          btn.textContent = t('plugins.confirmUninstall');
          const existingTimer = uninstallConfirmTimers.get(pluginId);
          if (existingTimer !== undefined) clearTimeout(existingTimer);
          uninstallConfirmTimers.set(
            pluginId,
            setTimeout(() => {
              uninstallConfirmTimers.delete(pluginId);
              if (btn.isConnected) {
                btn.classList.remove('confirm-danger');
                btn.textContent = t('plugins.uninstall');
              }
            }, 3000)
          );
        }
        return;
      }

      if (role === 'run-command') {
        const commandId = btn.dataset.commandId;
        if (!commandId || btn.disabled) return;
        btn.disabled = true;
        try {
          const res = await window.dreamApi.plugins.invokeCommand(pluginId, commandId);
          if (res && !res.ok) {
            showSyncToast(t('plugins.actionFailed', { msg: formatErrorMessage(res.error) }));
          }
        } catch (err) {
          showSyncToast(t('plugins.actionFailed', { msg: formatErrorMessage(err) }));
        } finally {
          btn.disabled = false;
        }
        return;
      }

      if (role === 'panel-config' || role === 'panel-auth' || role === 'panel-logs') {
        const nextMode = role.replace('panel-', '') as SubpanelMode;
        const prevMode = expandedPanelByPlugin.get(pluginId) || null;
        nextPluginSubpanelSeq(pluginId);
        if (prevMode === nextMode) {
          if (prevMode === 'auth') stopQrPolling();
          expandedPanelByPlugin.delete(pluginId);
          renderPluginList(state.plugins);
        } else {
          if (prevMode === 'auth') stopQrPolling();
          expandedPanelByPlugin.set(pluginId, nextMode);
          renderPluginList(state.plugins);
        }
      }
    });
  }

  window.addEventListener('dreamisle:plugins-changed', () => {
    const overlay = getEl('settingsOverlay');
    if (!overlay || !overlay.classList.contains('open')) {
      lastPluginStatusById = new Map((state.plugins || []).map((p) => [p.id, p.status]));
      return;
    }
    // 若仅处于中间 starting 状态且用户正展开配置表单，避免重建 DOM 打断输入或循环拉取子面板
    const nextMap = new Map((state.plugins || []).map((p) => [p.id, p.status]));
    let meaningfulChange = nextMap.size !== lastPluginStatusById.size;
    if (!meaningfulChange) {
      for (const [id, st] of nextMap) {
        if (lastPluginStatusById.get(id) !== st) {
          meaningfulChange = true;
          break;
        }
      }
    }
    lastPluginStatusById = nextMap;
    if (meaningfulChange) {
      renderPluginList(state.plugins);
    }
  });

  window.addEventListener('dreamisle:plugin-contributions-changed', () => {
    const overlay = getEl('settingsOverlay');
    if (overlay && overlay.classList.contains('open') && expandedPanelByPlugin.size === 0) {
      renderPluginList(state.plugins);
    }
  });
}
