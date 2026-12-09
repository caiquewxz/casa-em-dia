'use strict';

(() => {
  const button = document.querySelector('[data-push-toggle]');
  if (!button) return;

  const label = button.querySelector('.push-label');
  const toast = document.createElement('div');
  toast.className = 'push-toast';
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');
  document.body.appendChild(toast);

  const isIOS =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone =
    window.navigator.standalone === true ||
    window.matchMedia('(display-mode: standalone)').matches;
  const supported =
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window;

  let config = null;
  let registration = null;
  let busy = false;
  let toastTimer = null;

  function showToast(message, duration = 5200) {
    toast.textContent = message;
    toast.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('is-visible'), duration);
  }

  function setActive(active) {
    button.classList.toggle('is-active', Boolean(active));
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
    button.title = active
      ? 'Notificações ativas; clique para desativar neste dispositivo'
      : 'Ativar notificações neste dispositivo';
    button.setAttribute(
      'aria-label',
      active ? 'Notificações ativas; desativar' : 'Ativar notificações',
    );
    if (label) label.textContent = 'Notificações';
  }

  async function api(path, options = {}) {
    const response = await fetch(path, {
      ...options,
      headers: {
        'X-Requested-With': 'casa-em-dia',
        ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || 'Não foi possível concluir a ação.');
    }
    return data;
  }

  function applicationServerKey(value) {
    const padding = '='.repeat((4 - (value.length % 4)) % 4);
    const base64 = (value + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const bytes = new Uint8Array(raw.length);
    for (let index = 0; index < raw.length; index += 1) {
      bytes[index] = raw.charCodeAt(index);
    }
    return bytes;
  }

  async function ensureRegistration() {
    if (!('serviceWorker' in navigator)) return null;
    if (!registration) {
      registration = await navigator.serviceWorker.register('/sw.js');
    }
    return registration;
  }

  async function currentSubscription() {
    const reg = await ensureRegistration();
    if (!reg) return null;
    return reg.pushManager.getSubscription();
  }

  async function refresh() {
    if (!supported) {
      setActive(false);
      button.title = 'Este navegador não suporta notificações push';
      return;
    }
    if (!window.isSecureContext) {
      setActive(false);
      button.title = 'As notificações exigem HTTPS';
      return;
    }

    config = await api('/api/push/config');
    if (!config.enabled) {
      setActive(false);
      button.title = 'Notificações desativadas no servidor';
      return;
    }
    if (Notification.permission === 'denied') {
      setActive(false);
      button.title = 'Notificações bloqueadas nas configurações do navegador';
      return;
    }

    const subscription = await currentSubscription();
    if (!subscription) {
      setActive(false);
      return;
    }

    const status = await api(
      `/api/push/status?endpoint=${encodeURIComponent(subscription.endpoint)}`,
    );
    setActive(Boolean(status.subscribed));
    if (!status.subscribed) {
      button.title = 'Ativar notificações neste dispositivo';
    }
  }

  async function enable() {
    if (isIOS && !standalone) {
      showToast(
        'No iPhone/iPad, toque em Compartilhar > Adicionar à Tela de Início. Depois abra o Casa em Dia por esse ícone e ative as notificações.',
        9000,
      );
      return;
    }
    if (!window.isSecureContext) {
      showToast('As notificações só funcionam em HTTPS (ou localhost).');
      return;
    }
    if (!supported) {
      showToast('Este navegador não suporta notificações push.');
      return;
    }
    if (Notification.permission === 'denied') {
      showToast(
        'As notificações estão bloqueadas. Libere a permissão nas configurações do navegador.',
      );
      return;
    }

    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      showToast('Permissão de notificações não concedida.');
      return;
    }

    const reg = await navigator.serviceWorker.ready;
    let subscription = await reg.pushManager.getSubscription();
    if (subscription) {
      try {
        await subscription.unsubscribe();
      } catch {
        /* tenta criar outra assinatura */
      }
    }

    subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: applicationServerKey(config.publicKey),
    });

    await api('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({ subscription: subscription.toJSON() }),
    });

    const result = await api('/api/push/test', { method: 'POST', body: '{}' });
    setActive(true);
    if (result.devices > 0) {
      showToast('Notificações ativadas neste dispositivo.');
    } else {
      showToast(
        'Assinatura salva, mas o teste não foi entregue. Verifique a conexão e tente novamente.',
        8000,
      );
    }
  }

  async function disable({ silent = false } = {}) {
    try {
      const subscription = await currentSubscription();
      if (subscription) {
        await api('/api/push/unsubscribe', {
          method: 'POST',
          body: JSON.stringify({ endpoint: subscription.endpoint }),
        }).catch(() => {});
        await subscription.unsubscribe().catch(() => {});
      }
    } catch {
      /* segue com a saída */
    }
    setActive(false);
    if (!silent) showToast('Notificações desativadas neste dispositivo.');
  }

  button.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    button.setAttribute('aria-busy', 'true');
    try {
      if (button.classList.contains('is-active')) {
        await disable();
      } else {
        if (!config) config = await api('/api/push/config');
        if (!config.enabled) {
          showToast('Notificações desativadas no servidor.');
          return;
        }
        await enable();
      }
    } catch (error) {
      showToast(error.message || 'Não foi possível ativar as notificações.');
    } finally {
      busy = false;
      button.removeAttribute('aria-busy');
    }
  });

  window.CasaPush = { disable, refresh };

  refresh().catch(() => {
    setActive(false);
  });
})();
