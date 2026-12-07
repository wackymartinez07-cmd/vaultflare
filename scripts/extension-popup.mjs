/* global chrome, document, Event, HTMLInputElement */
import { setTimeout as delay } from 'node:timers/promises';

export async function until(check, message, timeout = 6000) {
  const end = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(35);
  } while (Date.now() < end);
  throw new Error(message);
}

export async function actionPopup(context, worker, site) {
  const session = await context.newCDPSession(site);
  await site.bringToFront();
  await worker.evaluate(() => chrome.action.openPopup());
  const url = new URL('/popup.html', worker.url()).href;
  const target = await until(
    async () =>
      (await session.send('Target.getTargets')).targetInfos.find((target) => target.url === url),
    'The native action popup did not open.',
  );
  const { sessionId } = await session.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: false,
  });
  let sequence = 0;
  const pending = new Map();
  session.on('Target.receivedMessageFromTarget', ({ sessionId: from, message }) => {
    if (from !== sessionId) return;
    const parsed = JSON.parse(message);
    const handler = pending.get(parsed.id);
    if (handler) handler(parsed);
  });
  const call = async (method, params) => {
    const id = ++sequence;
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => reject(new Error(`Action popup ${method} timed out.`)), 5000);
    pending.set(id, resolve);
    try {
      await session.send('Target.sendMessageToTarget', {
        sessionId,
        message: JSON.stringify({ id, method, params }),
      });
      const result = await promise;
      if (result.error) throw new Error(result.error.message);
      return result.result;
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  };
  const evaluate = async (fn, ...args) => {
    const result = await call('Runtime.evaluate', {
      expression: `(${fn})(...${JSON.stringify(args)})`,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) throw new Error('Action popup script failed.');
    return result.result.value;
  };
  const text = () => evaluate(() => document.body.innerText);
  const click = async (label) => {
    await until(
      () =>
        evaluate((label) => {
          const button = Array.from(document.querySelectorAll('button')).find(
            (button) => button.textContent === label && !button.disabled,
          );
          if (!button) return false;
          button.click();
          return true;
        }, label),
      `Action popup button ${label} was not enabled.`,
    );
  };
  const input = async (selector, value) => {
    await until(
      () =>
        evaluate(
          (selector, value) => {
            const input = document.querySelector(selector);
            if (!(input instanceof HTMLInputElement)) return false;
            input.focus();
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(
              input,
              value,
            );
            input.dispatchEvent(new Event('input', { bubbles: true }));
            return true;
          },
          selector,
          value,
        ),
      `Action popup field ${selector} was not available.`,
    );
  };
  return {
    text,
    click,
    input,
    evaluate,
    wait: async (textFragment, timeout) => {
      try {
        await until(
          async () => (await text()).includes(textFragment),
          `Action popup did not show ${textFragment}.`,
          timeout,
        );
      } catch (cause) {
        const notice = await evaluate(
          () => document.querySelector('[role="status"]')?.textContent,
        ).catch(() => undefined);
        if (!notice) throw cause;
        throw new Error(`${cause.message} Popup status: ${notice}`, { cause });
      }
    },
    close: async () => {
      await session.send('Target.closeTarget', { targetId: target.targetId });
      await session.detach();
    },
  };
}
