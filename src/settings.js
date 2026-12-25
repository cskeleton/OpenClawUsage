import { initLocaleControls, t } from './i18n.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

async function requestJson(fetchImpl, url, options) {
  const response = await fetchImpl(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || t('settings.requestFailed'));
    error.code = body.code || 'SETTINGS_REQUEST_FAILED';
    throw error;
  }
  return body;
}

export function buildSettingsPatch(values) {
  return {
    label: String(values.label || '').trim(),
    enabled: Boolean(values.enabled),
    targetId: values.targetId || null,
    intervalMinutes: Number(values.intervalMinutes),
  };
}

async function loadOptionalAgents(fetchImpl) {
  try {
    const response = await fetchImpl('/api/agents');
    if (!response || !response.ok) return null;
    const body = await response.json().catch(() => null);
    return body && Array.isArray(body.agents) ? body : null;
  } catch {
    return null;
  }
}

export async function loadSettingsData(fetchImpl = fetch) {
  const [config, status] = await Promise.all([
    requestJson(fetchImpl, '/api/sync/config'),
    requestJson(fetchImpl, '/api/sync/status'),
  ]);
  return { config, status };
}

export async function loadAgentsSettingsData(fetchImpl = fetch) {
  return loadOptionalAgents(fetchImpl);
}

export async function saveAgentsSettings(patch, fetchImpl = fetch) {
  return requestJson(fetchImpl, '/api/agents/settings', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(patch),
  });
}

export async function saveSettings(patch, fetchImpl = fetch) {
  return requestJson(fetchImpl, '/api/sync/settings', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(buildSettingsPatch(patch)),
  });
}

export async function runSettingsAction(action, targetId, fetchImpl = fetch) {
  if (action !== 'test' && action !== 'run') throw new Error('Unknown sync action');
  if (!targetId) throw new Error('A sync target is required');
  return requestJson(fetchImpl, `/api/sync/${action}`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ targetId }),
  });
}

function statusMarkup(status) {
  const rows = [
    ['settings.lastAttempt', status?.lastAttempt || '—'],
    ['settings.lastSuccess', status?.lastSuccess || '—'],
    ['settings.failureSince', status?.failureSince || '—'],
  ];
  return rows.map(([key, value]) => `
    <div class="settings-status-row">
      <span>${escapeHtml(t(key))}</span><strong>${escapeHtml(value)}</strong>
    </div>
  `).join('');
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function agentsCardMarkup(agentsConfig) {
  if (!agentsConfig || !Array.isArray(agentsConfig.agents)) return '';
  const externalAgents = agentsConfig.agents.filter((agent) => !agent.alwaysEnabled);
  if (!externalAgents.length) return '';

  const rows = externalAgents.map((agent) => {
    const detectedLabel = agent.detected
      ? t('settings.agentsDetected')
      : t('settings.agentsNotDetected');
    const sessionMeta = agent.detected
      ? t('settings.agentsSessionCount', { count: Number(agent.sessionCount || 0) })
      : '';
    const extraOption = agent.id === 'antigravity'
      ? `
        <label class="settings-toggle-field settings-agent-option">
          <input type="checkbox" data-agent-option="includeTranscriptFallback" data-agent-id="antigravity" ${agent.options?.includeTranscriptFallback ? 'checked' : ''} />
          <span>${escapeHtml(t('settings.agentsTranscriptFallback'))}</span>
        </label>
      `
      : '';
    return `
      <div class="settings-agent-row" data-agent-row="${escapeHtml(agent.id)}">
        <div class="settings-agent-main">
          <label class="settings-toggle-field">
            <input type="checkbox" data-agent-enabled="${escapeHtml(agent.id)}" ${agent.enabled ? 'checked' : ''} />
            <span class="settings-agent-id">${escapeHtml(agent.id)}</span>
          </label>
          <input type="text" class="settings-agent-label-input" data-agent-label="${escapeHtml(agent.id)}" value="${escapeHtml(agent.label || agent.id)}" maxlength="120" aria-label="${escapeHtml(agent.id)}" />
          <span class="settings-capability-badge ${agent.detected ? 'is-detected' : 'is-missing'}">${escapeHtml(detectedLabel)}</span>
          ${sessionMeta ? `<span class="settings-agent-meta">${escapeHtml(sessionMeta)}</span>` : ''}
        </div>
        ${extraOption}
      </div>
    `;
  }).join('');

  return `
    <div class="glass-card settings-card settings-agents-card" id="settings-agents-card">
      <div class="settings-card-heading">
        <div>
          <p class="settings-eyebrow">${escapeHtml(t('settings.agentsTitle'))}</p>
          <p class="settings-guidance">${escapeHtml(t('settings.agentsSubtitle'))}</p>
        </div>
      </div>
      <form id="agents-settings-form" class="settings-form">
        <div class="settings-agents-list">${rows}</div>
        <label class="settings-toggle-field">
          <input name="syncIncludeExternalAgents" type="checkbox" ${agentsConfig.syncIncludeExternalAgents !== false ? 'checked' : ''} />
          <span>${escapeHtml(t('settings.agentsSyncInclude'))}</span>
        </label>
        <p class="settings-guidance">${escapeHtml(t('settings.agentsHelp'))}</p>
        <button type="submit" class="btn-primary">${escapeHtml(t('settings.agentsSave'))}</button>
        <p id="agents-settings-message" class="settings-message" role="status" aria-live="polite"></p>
      </form>
    </div>
  `;
}

export function renderSettings(config, status = {}, agentsConfig = null) {
  const root = document.getElementById('settings-content');
  if (!root) return;
  const source = config?.source || { id: 'local', label: 'Local' };
  const settings = config?.settings || { enabled: false, targetId: null, intervalMinutes: 60 };
  const capabilities = config?.capabilities || {};
  const targets = Array.isArray(capabilities.outboundTargets) ? capabilities.outboundTargets : [];
  const hasTargets = capabilities.canSync && targets.length > 0;
  const hasSelectedTarget = typeof settings.targetId === 'string' && settings.targetId.length > 0;

  root.innerHTML = `
    <section class="settings-grid">
      <div class="glass-card settings-card">
        <div class="settings-card-heading">
          <div>
            <p class="settings-eyebrow">${escapeHtml(t('settings.currentSource'))}</p>
            <h2>${escapeHtml(source.label)}</h2>
            <p class="settings-source-id">${escapeHtml(source.id)}</p>
          </div>
          <span class="settings-capability-badge">${escapeHtml(capabilities.canExport ? t('settings.exportReady') : t('settings.localOnly'))}</span>
        </div>
        <form id="settings-form" class="settings-form">
          <label class="settings-field">
            <span>${escapeHtml(t('settings.label'))}</span>
            <input name="label" type="text" value="${escapeHtml(source.label)}" maxlength="120" required />
          </label>
          <label class="settings-toggle-field">
            <input name="enabled" type="checkbox" ${settings.enabled ? 'checked' : ''} ${hasTargets && hasSelectedTarget ? '' : 'disabled'} />
            <span>${escapeHtml(t('settings.enabled'))}</span>
          </label>
          ${hasTargets ? `
            <label class="settings-field">
              <span>${escapeHtml(t('settings.target'))}</span>
              <select name="targetId" aria-label="${escapeHtml(t('settings.target'))}">
                <option value="">${escapeHtml(t('settings.noTarget'))}</option>
                ${targets.map((target) => `<option value="${escapeHtml(target.id)}" ${target.id === settings.targetId ? 'selected' : ''}>${escapeHtml(target.label || target.id)}</option>`).join('')}
              </select>
            </label>
          ` : `
            <p class="settings-guidance" data-settings-guidance>${escapeHtml(t('settings.noTargetsGuidance'))}</p>
          `}
          <label class="settings-field settings-interval-field">
            <span>${escapeHtml(t('settings.intervalMinutes'))}</span>
            <input name="intervalMinutes" type="number" min="1" max="10080" step="1" value="${escapeHtml(settings.intervalMinutes)}" required />
          </label>
          <button type="submit" class="btn-primary">${escapeHtml(t('settings.save'))}</button>
          <p id="settings-message" class="settings-message" role="status" aria-live="polite"></p>
        </form>
      </div>
      <div class="glass-card settings-card">
        <p class="settings-eyebrow">${escapeHtml(t('settings.syncStatus'))}</p>
        <div class="settings-status-list">${statusMarkup(status)}</div>
        <p class="settings-status-error" id="settings-status-error">${status?.error ? escapeHtml(status.error) : ''}</p>
        ${hasTargets ? `
          <div class="settings-actions">
            <button type="button" class="btn-secondary" data-settings-action="test">${escapeHtml(t('settings.testConnection'))}</button>
            <button type="button" class="btn-primary" data-settings-action="run">${escapeHtml(t('settings.syncNow'))}</button>
          </div>
        ` : ''}
      </div>
      <div class="glass-card settings-card settings-help-card">
        <p class="settings-eyebrow">${escapeHtml(t('settings.sshHelpTitle'))}</p>
        <p>${escapeHtml(t('settings.sshHelp'))}</p>
      </div>
      ${agentsCardMarkup(agentsConfig)}
    </section>
  `;
}

function setMessage(message, isError = false) {
  const el = document.getElementById('settings-message');
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('is-error', isError);
}

async function loadStatus(fetchImpl) {
  return requestJson(fetchImpl, '/api/sync/status');
}

function bindSettingsInteractions(config, status, agentsConfig, fetchImpl) {
  const root = document.getElementById('settings-content');
  const form = document.getElementById('settings-form');
  if (!root || !form) return;

  const targetControl = form.elements.targetId;
  const enabledControl = form.elements.enabled;
  if (targetControl && enabledControl) {
    targetControl.addEventListener('change', () => {
      enabledControl.disabled = !targetControl.value;
      if (enabledControl.disabled) enabledControl.checked = false;
    });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(form).entries());
    try {
      const savedConfig = await saveSettings({
        label: values.label,
        enabled: form.elements.enabled.checked,
        targetId: values.targetId || null,
        intervalMinutes: values.intervalMinutes,
      }, fetchImpl);
      const savedStatus = await loadStatus(fetchImpl);
      // The PUT response is the public config projection. Rendering it before
      // the success message keeps heading, controls, and feedback in sync.
      const nextConfig = savedConfig?.source ? savedConfig : config;
      renderSettings(nextConfig, savedStatus, agentsConfig);
      bindSettingsInteractions(nextConfig, savedStatus, agentsConfig, fetchImpl);
      setMessage(t('settings.saveSuccess'));
    } catch {
      setMessage(t('settings.saveFailed'), true);
    }
  });

  root.querySelectorAll('[data-settings-action]').forEach((button) => {
    button.addEventListener('click', async () => {
      const target = form.elements.targetId?.value || config.settings?.targetId;
      if (!target) return;
      try {
        await runSettingsAction(button.dataset.settingsAction, target, fetchImpl);
        const latestStatus = await loadStatus(fetchImpl);
        // Action status is persisted by the server; replace the old card and
        // bind the new action nodes once so no stale listener survives.
        renderSettings(config, latestStatus, agentsConfig);
        bindSettingsInteractions(config, latestStatus, agentsConfig, fetchImpl);
        setMessage(button.dataset.settingsAction === 'test' ? t('settings.testSuccess') : t('settings.syncSuccess'));
      } catch {
        setMessage(t('settings.actionFailed'), true);
      }
    });
  });

  const agentsForm = document.getElementById('agents-settings-form');
  if (agentsForm && agentsConfig) {
    agentsForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const msgEl = document.getElementById('agents-settings-message');
      const agentsPatch = {};
      agentsForm.querySelectorAll('[data-agent-enabled]').forEach((cb) => {
        const id = cb.dataset.agentEnabled;
        const labelInput = agentsForm.querySelector(`[data-agent-label="${id}"]`);
        const entry = {
          enabled: cb.checked,
          label: String(labelInput?.value || id).trim() || id,
        };
        if (id === 'antigravity') {
          const fallbackCb = agentsForm.querySelector('[data-agent-id="antigravity"][data-agent-option="includeTranscriptFallback"]');
          if (fallbackCb) {
            entry.options = { includeTranscriptFallback: fallbackCb.checked };
          }
        }
        agentsPatch[id] = entry;
      });
      const patch = {
        syncIncludeExternalAgents: Boolean(agentsForm.elements.syncIncludeExternalAgents?.checked),
        agents: agentsPatch,
      };
      try {
        const savedAgents = await saveAgentsSettings(patch, fetchImpl);
        renderSettings(config, status, savedAgents);
        bindSettingsInteractions(config, status, savedAgents, fetchImpl);
        const nextMsg = document.getElementById('agents-settings-message');
        if (nextMsg) {
          nextMsg.textContent = t('settings.agentsSaveSuccess');
          nextMsg.classList.remove('is-error');
        }
      } catch {
        if (msgEl) {
          msgEl.textContent = t('settings.agentsSaveFailed');
          msgEl.classList.add('is-error');
        }
      }
    });
  }
}

export async function initSettings(fetchImpl = fetch, { includeAgents = false } = {}) {
  const root = document.getElementById('settings-content');
  if (!root) return;
  try {
    const [{ config, status }, agentsConfig] = await Promise.all([
      loadSettingsData(fetchImpl),
      includeAgents ? loadOptionalAgents(fetchImpl) : Promise.resolve(null),
    ]);
    renderSettings(config, status, agentsConfig);
    bindSettingsInteractions(config, status, agentsConfig, fetchImpl);
  } catch {
    root.innerHTML = `<p class="settings-message is-error" role="status">${escapeHtml(t('settings.loadFailed'))}</p>`;
  }
}

initLocaleControls();
if (document.getElementById('settings-app')) initSettings(fetch, { includeAgents: true });

window.addEventListener('openclaw-localechange', () => {
  if (document.getElementById('settings-app')) initSettings(fetch, { includeAgents: true });
});
