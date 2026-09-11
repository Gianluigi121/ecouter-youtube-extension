(function runEcouterOptions() {
  'use strict';

  const CONSENT_KEY = 'ecouterCloudAudioConsentV1';
  const CONSENT_UPDATED = 'ecouter:cloud-consent-updated';
  const checkbox = document.querySelector('[data-online-consent]');
  const save = document.querySelector('[data-save]');
  const status = document.querySelector('[data-status]');
  const originLabel = document.querySelector('[data-origin]');

  function configuredOrigin() {
    const value = String(globalThis.EcouterConfig?.studyMapApiBaseUrl || '');
    if (!value) return '';
    try {
      const url = new URL(value);
      const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
      return url.protocol === 'https:' || local ? `${url.origin}/*` : '';
    } catch {
      return '';
    }
  }

  function show(message, tone = '') {
    status.textContent = message;
    status.dataset.tone = tone;
  }

  async function load() {
    const origin = configuredOrigin();
    originLabel.textContent = origin
      ? `Configured service: ${origin.slice(0, -2)}`
      : 'No online StudyMap service is configured in this build.';
    const stored = await chrome.storage.local.get(CONSENT_KEY);
    const permitted = origin ? await chrome.permissions.contains({ origins: [origin] }) : false;
    checkbox.checked = stored[CONSENT_KEY] === true && permitted;
  }

  save.addEventListener('click', async () => {
    save.disabled = true;
    show('Saving…');
    try {
      const origin = configuredOrigin();
      if (checkbox.checked && !origin) {
        throw new Error('Configure a secure StudyMap service URL before enabling online processing.');
      }
      let enabled = false;
      if (checkbox.checked) {
        enabled = await chrome.permissions.request({ origins: [origin] });
        if (!enabled) throw new Error('Chrome did not grant access to the configured service origin.');
      } else if (origin) {
        await chrome.permissions.remove({ origins: [origin] });
      }
      await chrome.storage.local.set({ [CONSENT_KEY]: enabled });
      await chrome.runtime.sendMessage({ type: CONSENT_UPDATED, enabled });
      checkbox.checked = enabled;
      show(enabled
        ? 'Online processing is enabled for your next activation.'
        : 'Online processing is off; active online transports were stopped.', 'ready');
    } catch (error) {
      checkbox.checked = false;
      await chrome.storage.local.set({ [CONSENT_KEY]: false });
      const origin = configuredOrigin();
      if (origin) await chrome.permissions.remove({ origins: [origin] }).catch(() => false);
      await chrome.runtime.sendMessage({ type: CONSENT_UPDATED, enabled: false }).catch(() => undefined);
      show(error?.message || 'The preference could not be saved.', 'error');
    } finally {
      save.disabled = false;
    }
  });

  void load().catch((error) => show(error?.message || 'Options could not load.', 'error'));
})();
