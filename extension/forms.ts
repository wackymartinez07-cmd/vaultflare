import { matchOrigin } from './origin';

export type LoginForm = {
  form: HTMLFormElement;
  username: HTMLInputElement | null;
  password: HTMLInputElement | null;
  action: string;
};
const otherPurpose =
  /(?:^|[^a-z])(?:register|registration|sign[\s_-]*up|create[\s_-]*(?:an?[\s_-]*)?account|recover(?:y)?|forgot|reset|change[\s_-]*password|new[\s_-]*password|master[\s_-]*password)(?:$|[^a-z])/i;
const usernameKind = /(?:user(?:name)?|e-?mail|login|identifier)/i;

function editable(input: HTMLInputElement): boolean {
  if (
    input.getRootNode() !== document ||
    input.disabled ||
    input.readOnly ||
    input.matches(':disabled') ||
    input.closest('[hidden],[inert],[aria-hidden="true"]') ||
    !input.checkVisibility({
      opacityProperty: true,
      visibilityProperty: true,
      contentVisibilityAuto: true,
    })
  )
    return false;
  const { width, height, top, left, right, bottom } = input.getBoundingClientRect();
  return (
    width > 0 && height > 0 && bottom > 0 && right > 0 && top < innerHeight && left < innerWidth
  );
}
function tokens(input: HTMLInputElement) {
  return input.autocomplete.toLowerCase().split(/\s+/);
}
function actionUrl(value: string | null, href: string): string | undefined {
  try {
    const action = value ? new URL(value, document.baseURI).href : href;
    return matchOrigin(action, href) && !otherPurpose.test(new URL(action).pathname)
      ? action
      : undefined;
  } catch {
    return undefined;
  }
}
export function inspectForm(form: HTMLFormElement, href: string): LoginForm | null {
  if (
    form.getRootNode() !== document ||
    otherPurpose.test(
      `${form.id} ${form.getAttribute('name') ?? ''} ${form.getAttribute('aria-label') ?? ''}`,
    ) ||
    otherPurpose.test(new URL(href).pathname)
  )
    return null;
  const action = actionUrl(form.getAttribute('action'), href);
  if (!action) return null;
  const inputs: HTMLInputElement[] = [];
  for (const control of form.elements) {
    if (control instanceof HTMLInputElement) inputs.push(control);
    if (
      (control instanceof HTMLButtonElement || control instanceof HTMLInputElement) &&
      ['submit', 'image'].includes(control.type)
    ) {
      const label =
        control instanceof HTMLButtonElement
          ? (control.textContent ?? '')
          : (control.getAttribute('aria-label') ?? '');
      if (
        otherPurpose.test(label) ||
        (control.hasAttribute('formaction') && !actionUrl(control.getAttribute('formaction'), href))
      )
        return null;
    }
  }
  if (
    inputs.some(
      (input) =>
        tokens(input).includes('new-password') ||
        (input.type === 'password' &&
          otherPurpose.test(
            `${input.name} ${input.id} ${input.getAttribute('aria-label') ?? ''} ${input.placeholder}`,
          )),
    )
  )
    return null;
  const passwords = inputs.filter((input) => input.type === 'password');
  if (passwords.length > 1) return null;
  const password = passwords[0] ?? null;
  if (
    password &&
    (!editable(password) ||
      !form.contains(password) ||
      tokens(password).some(
        (token) =>
          token &&
          !['off', 'on', 'current-password', 'webauthn'].includes(token) &&
          !token.startsWith('section-'),
      ))
  )
    return null;
  const candidates = inputs.filter(
    (input) =>
      ['text', 'email', 'tel'].includes(input.type) && form.contains(input) && editable(input),
  );
  const designated = candidates.filter((input) => tokens(input).includes('username'));
  const named = candidates.filter(
    (input) => usernameKind.test(`${input.name} ${input.id}`) || input.type === 'email',
  );
  const eligible = designated.length ? designated : password ? named : [];
  if (eligible.length > 1) return null;
  const username = eligible[0] ?? null;
  if (!password && !username) return null;
  return { form, action, username, password };
}
export function focusedForm(input: Element | null, href: string): LoginForm | null {
  if (!(input instanceof HTMLInputElement) || !input.form) return null;
  const form = inspectForm(input.form, href);
  return form && (input === form.username || input === form.password) ? form : null;
}
export function currentForm(expected: LoginForm, href: string): boolean {
  const actual = inspectForm(expected.form, href);
  return (
    !!actual &&
    actual.username === expected.username &&
    actual.password === expected.password &&
    actual.action === expected.action
  );
}
export function findForm(href: string): LoginForm | null {
  const selected = focusedForm(document.activeElement, href);
  if (selected) return selected;
  let match: LoginForm | null = null;
  for (const form of document.forms) {
    const candidate = inspectForm(form, href);
    if (!candidate) continue;
    if (match) return null;
    match = candidate;
  }
  return match;
}
