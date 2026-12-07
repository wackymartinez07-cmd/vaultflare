import { browser } from './browser';
import { currentForm, findForm, focusedForm, type LoginForm } from './forms';
import { httpsOrigin } from './origin';
import type { Flags } from './policy';
import { object, Peer } from './port';
import type { FormChoice } from './sites';

const globals = globalThis as typeof globalThis & { vaultflareSite?: true };
if (!globals.vaultflareSite && window.top === window && httpsOrigin(location.href)) {
  globals.vaultflareSite = true;
  const href = location.href;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  let choice: { token: string; form: LoginForm; expires: number } | undefined;
  let flags: Flags = { inline: false, save: false };
  let menu: HTMLIFrameElement | undefined;
  let intended: { kind: keyof Flags; anchor: HTMLInputElement; form: LoginForm } | undefined;
  let menuTimer: number | undefined;
  let ignoreFocus = false;
  const menuUrl = browser.runtime.getURL('menu.html');
  const menuOrigin = browser.runtime.getURL('').slice(0, -1);
  const live = () => peer.alive && location.href === href && document.visibilityState === 'visible';
  function prepare(form: LoginForm): FormChoice {
    choice = { token: crypto.randomUUID(), form, expires: performance.now() + 45_000 };
    return { token: choice.token, username: !!form.username, password: !!form.password };
  }
  function take(token: unknown) {
    const selected = choice;
    choice = undefined;
    if (
      !selected ||
      selected.token !== token ||
      performance.now() > selected.expires ||
      !live() ||
      !currentForm(selected.form, href)
    )
      throw new Error('The selected sign-in fields changed. Choose the login again.');
    return selected.form;
  }
  const peer = new Peer(
    browser.runtime.connect({ name: 'site' }),
    (value) => {
      const command = object(value);
      if (command?.op === 'watch') {
        const selected = object(command.flags);
        flags = { inline: selected?.inline === true, save: selected?.save === true };
        document.addEventListener('focusin', focus, true);
        document.addEventListener('input', input, true);
        document.addEventListener('keydown', keyboard, true);
        void offer(document.activeElement, 'inline');
        return;
      }
      if (command?.op === 'dismiss') {
        dismiss(command.restore === true);
        return;
      }
      if (!live()) throw new Error('The sign-in document is no longer active.');
      if (command?.op === 'prepare') {
        const form = findForm(href);
        if (!form) throw new Error('No safe sign-in fields were found on this page.');
        return prepare(form);
      }
      if (command?.op === 'import') {
        if (!flags.save) throw new Error('Save review is disabled for this site.');
        const form = take(command.token);
        if (!form.password) throw new Error('This form has no safe password field.');
        return { username: form.username?.value ?? '', password: form.password.value };
      }
      if (command?.op === 'fill') {
        dismiss(false);
        const form = take(command.token);
        const values = object(command.values);
        if (
          !values ||
          (form.username && typeof values.username !== 'string') ||
          (form.password && typeof values.password !== 'string')
        )
          throw new Error('The selected sign-in fields changed.');
        for (const [input, text] of [
          [form.username, values.username],
          [form.password, values.password],
        ] as const) {
          if (!input || typeof text !== 'string') continue;
          if (!live() || !currentForm(form, href))
            throw new Error('The selected sign-in fields changed.');
          setValue.call(input, text);
          input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          if (input.value !== text || !live() || !currentForm(form, href))
            throw new Error('The selected sign-in fields changed.');
        }
        return { placed: true };
      }
      throw new Error('Unknown sign-in action.');
    },
    () => {
      globals.vaultflareSite = undefined;
      choice = undefined;
      dismiss(false);
      document.removeEventListener('focusin', focus, true);
      document.removeEventListener('input', input, true);
      document.removeEventListener('keydown', keyboard, true);
      window.removeEventListener('pagehide', hide);
      document.removeEventListener('visibilitychange', visibility);
    },
  );
  function hide() {
    peer.close();
  }
  function visibility() {
    if (document.hidden) {
      choice = undefined;
      dismiss(false);
    }
  }
  function dismiss(restore: boolean) {
    const anchor = intended?.anchor;
    intended = undefined;
    window.clearTimeout(menuTimer);
    menu?.remove();
    menu = undefined;
    if (restore && anchor?.isConnected) {
      choice = undefined;
      ignoreFocus = true;
      try {
        anchor.focus();
      } finally {
        ignoreFocus = false;
      }
    }
  }
  async function offer(anchor: EventTarget | null, kind: keyof Flags) {
    if (ignoreFocus || !flags[kind] || !live()) return;
    if (!(anchor instanceof HTMLInputElement)) return;
    const form = focusedForm(anchor, href);
    if (
      !form ||
      (kind === 'save' && !form.password) ||
      (menu &&
        intended?.form.form === form.form &&
        intended.kind === kind &&
        currentForm(intended.form, href))
    )
      return;
    dismiss(false);
    const requested = { kind, anchor, form };
    intended = requested;
    try {
      const challenge = await peer.call<string | null>(
        { op: 'offer', kind, form: prepare(form) },
        3000,
      );
      if (
        !challenge ||
        intended !== requested ||
        !live() ||
        !currentForm(form, href) ||
        document.activeElement !== anchor
      ) {
        if (intended === requested) dismiss(false);
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const menuHeight = kind === 'inline' ? 210 : 100;
      const frame = document.createElement('iframe');
      frame.title = kind === 'inline' ? 'Vaultflare suggestions' : 'Vaultflare save review';
      frame.src = menuUrl;
      frame.style.cssText = `position:fixed;left:${Math.max(0, Math.min(rect.left, innerWidth - 312))}px;top:${Math.max(0, Math.min(rect.bottom + 4, innerHeight - menuHeight))}px;width:310px;max-width:100vw;height:${menuHeight}px;border:0;border-radius:8px;z-index:2147483647;`;
      frame.addEventListener(
        'load',
        () => {
          if (menu === frame && live() && currentForm(form, href))
            frame.contentWindow?.postMessage({ type: 'vaultflare-invite', challenge }, menuOrigin);
        },
        { once: true },
      );
      menu = frame;
      document.documentElement.appendChild(frame);
      menuTimer = window.setTimeout(() => dismiss(false), 40_000);
    } catch {
      if (intended === requested) dismiss(false);
    }
  }
  function focus(event: Event) {
    if (event.isTrusted) void offer(event.target, 'inline');
  }
  function input(event: Event) {
    if (event.isTrusted) void offer(event.target, 'save');
  }
  function keyboard(event: KeyboardEvent) {
    if (
      !event.isTrusted ||
      !menu ||
      !(event.target instanceof HTMLInputElement) ||
      event.target.form !== intended?.form.form
    )
      return;
    if (event.key === 'Escape') {
      event.preventDefault();
      dismiss(true);
    }
  }
  window.addEventListener('pagehide', hide, { once: true });
  document.addEventListener('visibilitychange', visibility);
}
