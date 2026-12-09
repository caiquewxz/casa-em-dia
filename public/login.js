'use strict';

const form = document.querySelector('form[data-form="login"]');
const errorBox = document.querySelector('[data-error]');
const button = form.querySelector('button[type="submit"]');

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errorBox.hidden = true;

  const data = new FormData(form);
  const username = String(data.get('username') || '').trim();
  const password = String(data.get('password') || '');

  if (!username || !password) {
    showError('Preencha o usuário e a senha.');
    return;
  }

  button.disabled = true;

  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'casa-em-dia',
      },
      body: JSON.stringify({ username, password }),
    });

    let payload = {};
    try {
      payload = await response.json();
    } catch {
      payload = {};
    }

    if (!response.ok) {
      throw new Error(payload.error || 'Não foi possível entrar.');
    }

    window.location.href = payload.me.role === 'admin' ? '/admin/' : '/usuario/';
  } catch (error) {
    showError(error.message || 'Não foi possível entrar. Tente novamente.');
    button.disabled = false;
  }
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {
    /* o app continua funcionando sem service worker */
  });
}
