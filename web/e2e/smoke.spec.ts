// The smoke suite: a few flows only the real page can check, against the build as deployed
// (design/testing.md#end-to-end-tests). Every test fails on a CSP violation or a page error.
import { test as base, expect, type Page, type Worker } from '@playwright/test';

/** What the fixture adds to a Worker's global scope. */
interface WorkerScope {
  violations: string[];
  addEventListener(
    type: 'securitypolicyviolation',
    listener: (event: SecurityPolicyViolationEvent) => void,
  ): void;
}

const CSP =
  "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; " +
  "form-action 'none'; frame-ancestors 'none'";

/** What the page reports that it must not: CSP violations, from the page or its Worker, and errors. */
const test = base.extend<{ problems: string[] }>({
  problems: [
    async ({ page }, use) => {
      const problems: string[] = [];
      page.on('console', (message) => {
        if (/Content Security Policy|Refused to/i.test(message.text())) {
          problems.push(message.text());
        }
      });
      page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
      // A Worker's violations fire in its own scope, which the page's listener does not see: each
      // Worker keeps its own, read at the end.
      const workers: Worker[] = [];
      page.on('worker', (worker) => {
        workers.push(worker);
        void worker
          .evaluate(() => {
            const scope = globalThis as unknown as WorkerScope;
            scope.violations = [];
            scope.addEventListener('securitypolicyviolation', (event) => {
              scope.violations.push(`${event.violatedDirective} ${event.blockedURI}`);
            });
          })
          .catch(() => {});
      });
      await page.addInitScript(() => {
        document.addEventListener('securitypolicyviolation', (event) => {
          console.error(
            `Content Security Policy violation: ${event.violatedDirective} ${event.blockedURI}`,
          );
        });
      });
      await use(problems);
      for (const worker of workers) {
        const found = await worker
          .evaluate(() => (globalThis as unknown as WorkerScope).violations ?? [])
          .catch(() => []);
        problems.push(...found.map((violation) => `worker: ${violation}`));
      }
      expect(problems).toEqual([]);
    },
    { auto: true },
  ],
});

/** Replaces the code in the editor. */
async function setCode(page: Page, code: string) {
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText(code);
}

const consoleRegion = (page: Page) => page.getByRole('region', { name: 'Console' });

test.describe('the server', () => {
  test('sends the security headers on every response, 404s included', async ({ request }) => {
    for (const [path, status] of [
      ['/', 200],
      ['/missing', 404],
      ['/assets/', 404],
      ['/.hidden', 404],
    ] as const) {
      const response = await request.get(path);
      expect(response.status(), path).toBe(status);
      const headers = response.headers();
      expect(headers['content-security-policy'], path).toBe(CSP);
      expect(headers['x-content-type-options'], path).toBe('nosniff');
      expect(headers['referrer-policy'], path).toBe('no-referrer');
      expect(headers['cross-origin-opener-policy'], path).toBe('same-origin');
      expect(headers['cache-control'], path).toBe('no-cache');
    }
  });

  test('serves the licenses as plain text', async ({ request }) => {
    const license = await request.get('/LICENSE.txt');
    expect(license.headers()['content-type']).toBe('text/plain; charset=utf-8');
    expect(await license.text()).toContain('GNU AFFERO GENERAL PUBLIC LICENSE');
    const notices = await request.get('/THIRD-PARTY-LICENSES.txt');
    expect(notices.headers()['content-type']).toBe('text/plain; charset=utf-8');
    expect(await notices.text()).toMatch(/^playground-cc is licensed under/);
  });

  test("revalidates the build's files on every load", async ({ request }) => {
    const page = await (await request.get('/')).text();
    const script = page.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
    expect(script).toBeDefined();
    const response = await request.get(script as string);
    expect(response.headers()['cache-control']).toBe('no-cache');
    expect(response.headers()['last-modified']).toBeDefined();
  });
});

test.describe('the page', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('runs the 0.9 starter program in the Worker with no leaks', async ({ page }) => {
    for (const name of ['main.c', 'list.h', 'list.c']) {
      await expect(page.getByRole('tab', { name })).toBeVisible();
    }
    const input = page.getByRole('textbox', { name: 'Input' });
    const endButton = page.getByRole('button', { name: 'End of input' });
    await expect(input).toBeDisabled();
    await expect(endButton).toBeDisabled();

    await page.getByRole('button', { name: 'Run' }).click();
    await expect(consoleRegion(page).locator('.overflow-auto')).toHaveText(
      'first=10 -> second=20 -> third=30\nProgram exited with status 0.',
    );
    await expect(page.getByRole('status')).toHaveText('Exited with status 0');
    await expect(input).toBeDisabled();
    await expect(endButton).toBeDisabled();
  });

  test('reloads the page and keeps the edited code', async ({ page }) => {
    await setCode(
      page,
      '#include <stdio.h>\nint main(void) {\nputs("debounced save");\nreturn 0;\n}\n',
    );
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('playground-cc.code')))
      .toContain('debounced save');
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Code' })).toContainText('debounced save');

    await setCode(
      page,
      '#include <stdio.h>\nint main(void) {\nputs("saved across reload");\nreturn 0;\n}\n',
    );
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Code' })).toContainText('saved across reload');
    await page.getByRole('button', { name: 'Run' }).click();
    await expect(consoleRegion(page).locator('.overflow-auto')).toHaveText(
      'saved across reload\nProgram exited with status 0.',
    );
  });

  test('runs an interactive stdin program in the Worker', async ({ page }) => {
    await setCode(
      page,
      '#include <stdio.h>\nint main(void) {\nchar name[32];\nprintf("Your name: ");\nif (fgets(name, 32, stdin) == NULL) return 0;\nprintf("Hello, %sTwo: ", name);\nint a = 0;\nif (scanf("%d", &a) == 1) printf("val=%d\\n", a);\nreturn 0;\n}\n',
    );
    const input = page.getByRole('textbox', { name: 'Input' });
    const endButton = page.getByRole('button', { name: 'End of input' });

    await page.getByRole('button', { name: 'Run' }).click();
    await expect(page.getByRole('status')).toHaveText('Waiting for input');
    await expect(input).toBeEnabled();
    await expect(input).toBeFocused();
    await expect(consoleRegion(page).locator('.overflow-auto')).toHaveText('Your name: ');

    await input.fill('Ada');
    await input.press('Enter');
    await expect(page.getByRole('status')).toHaveText('Waiting for input');
    await expect(consoleRegion(page).locator('.overflow-auto')).toHaveText(
      'Your name: Ada\nHello, Ada\nTwo: ',
    );

    await input.fill('42');
    await input.press('Enter');
    await expect(consoleRegion(page).locator('.overflow-auto')).toHaveText(
      'Your name: Ada\nHello, Ada\nTwo: 42\nval=42\nProgram exited with status 0.',
    );
    await expect(page.getByRole('status')).toHaveText('Exited with status 0');
    await expect(input).toBeDisabled();
    await expect(endButton).toBeDisabled();
  });

  test('shows a leak report on exit and jumps editor selection to the allocation', async ({
    page,
  }) => {
    await setCode(
      page,
      '#include <stdlib.h>\nint main(void) {\nvoid *p = malloc(16);\n(void)p;\nreturn 0;\n}\n',
    );
    await page.getByRole('button', { name: 'Run' }).click();
    await expect(consoleRegion(page).locator('.overflow-auto')).toHaveText(
      'Program exited with status 0.Memory leak: 1 block not freed (16 bytes).16 bytes allocated at main.c, line 3, column 11',
    );
    await page.getByRole('button', { name: 'main.c, line 3, column 11' }).click();
    await expect(page.locator('.cm-content')).toBeFocused();
    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '');
    expect(selected).toBe('malloc(16)');
  });

  test('stops an infinite loop', async ({ page }) => {
    // The page's clock is the test's, so the second before Stop shows passes at once, and the
    // run cannot use up its steps first.
    await page.clock.install();
    await page.goto('/');
    await setCode(page, 'int main(void) {\nint i = 0;\nfor (;;) i = (i + 1) % 7;\n}\n');
    await page.getByRole('button', { name: 'Run' }).click();
    await expect(page.getByRole('button', { name: 'Run' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await page.clock.fastForward(1000);
    await page.getByRole('button', { name: 'Stop' }).click();
    await expect(consoleRegion(page).locator('.overflow-auto')).toHaveText('Program stopped.');
    await expect(page.getByRole('button', { name: 'Run' })).toBeVisible();
  });

  test('stops a program waiting for input', async ({ page }) => {
    await page.clock.install();
    await page.goto('/');
    await setCode(page, '#include <stdio.h>\nint main(void) {\nreturn getchar();\n}\n');
    await page.getByRole('button', { name: 'Run' }).click();
    await expect(page.getByRole('status')).toHaveText('Waiting for input');
    await page.clock.fastForward(1000);
    await page.getByRole('button', { name: 'Stop' }).click();
    await expect(consoleRegion(page).locator('.overflow-auto')).toHaveText('Program stopped.');
    await expect(page.getByRole('button', { name: 'Run' })).toBeVisible();
  });

  test('shows a diagnostic in the console and its marker in the editor', async ({ page }) => {
    await setCode(page, 'int main(void) {\nint zero = 0;\nreturn 1 / zero;\n}\n');
    await page.keyboard.press('ControlOrMeta+Enter');
    await expect(consoleRegion(page)).toContainText('Division by zero. main.c, line 3, column 8');
    await expect(page.locator('.cm-lintRange-error')).toHaveText('1 / zero');
  });

  test('opens the third-party licenses from the settings', async ({ page }) => {
    await page.getByRole('button', { name: 'Settings' }).click();
    const opened = page.waitForEvent('popup');
    await page.getByRole('link', { name: /^Licenses/ }).click();
    const licenses = await opened;
    await expect(licenses.locator('body')).toContainText('playground-cc is licensed under');
  });

  test('debugs the starter program with break, run, next, print, backtrace, continue, and quit', async ({
    page,
  }) => {
    const runButton = page.getByRole('button', { name: 'Run' });
    const debugButton = page.getByRole('button', { name: 'Debug' });
    const cmdInput = page.getByRole('textbox', { name: 'Debugger command' });
    const consoleOut = consoleRegion(page).locator('.overflow-auto');

    const sendCommand = async (cmd: string) => {
      await cmdInput.fill(cmd);
      await cmdInput.press('Enter');
    };

    await debugButton.click();
    await expect(page.getByRole('status')).toHaveText('Paused');
    await expect(cmdInput).toBeEnabled();
    await expect(runButton).toBeDisabled();
    await expect(debugButton).toBeDisabled();

    await sendCommand('break push_front');
    await expect(consoleOut).toContainText('Breakpoint 1');

    await sendCommand('run');
    await expect(consoleOut).toContainText('Breakpoint 1, push_front ()');
    await expect(page.getByRole('tab', { name: 'list.c' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.locator('.cm-pausedLine')).toHaveCount(1);
    await expect(runButton).toBeDisabled();

    await sendCommand('next');
    await expect(page.locator('.cm-pausedLine')).toHaveCount(1);

    await sendCommand('print value');
    await expect(consoleOut).toContainText('$1 = 30');

    await sendCommand('backtrace');
    await expect(consoleOut).toContainText('#0  push_front ()');
    await expect(consoleOut).toContainText('#1  main ()');

    await sendCommand('delete 1');
    await sendCommand('continue');
    await expect(consoleOut).toContainText('first=10 -> second=20 -> third=30');
    await expect(consoleOut).toContainText('Program exited with status 0.');
    await expect(page.getByRole('status')).toHaveText('Paused');

    await sendCommand('quit');
    await expect(page.getByRole('status')).toHaveText('Stopped');
    await expect(runButton).toBeEnabled();
    await expect(debugButton).toBeEnabled();
  });

  test('opens the memory view on the starter program, steps forward and back, and closes', async ({
    page,
  }) => {
    const runButton = page.getByRole('button', { name: 'Run' });
    const memoryButton = page.getByRole('button', { name: 'Memory' });
    await memoryButton.click();

    const dialog = page.getByRole('dialog', { name: 'Memory view' });
    await expect(dialog).toBeVisible();

    const stepBack = dialog.getByRole('button', { name: 'Step back' });
    const stepForward = dialog.getByRole('button', { name: 'Step forward' });
    const closeButton = dialog.getByRole('button', { name: 'Close' });

    await expect(stepBack).toBeDisabled();
    await expect(stepForward).toBeEnabled();
    await expect(dialog.locator('header')).toContainText('Paused');
    for (const name of ['main.c', 'list.h', 'list.c']) {
      await expect(dialog.getByRole('tab', { name })).toBeVisible();
    }
    await expect(dialog.getByRole('tab', { name: 'main.c' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(dialog).toContainText('main.c:5');
    await expect(dialog.locator('footer')).toContainText('main.c:5:');

    await stepForward.click();
    await expect(dialog.locator('footer')).toContainText('main.c:6:');
    await expect(stepBack).toBeEnabled();
    await expect(dialog.getByRole('gridcell', { name: /^names\[0\]/ })).toBeVisible();

    await stepBack.click();
    await expect(dialog.locator('footer')).toContainText('main.c:5:');
    await expect(stepBack).toBeDisabled();

    await closeButton.click();
    await expect(dialog).toBeHidden();
    await expect(memoryButton).toBeEnabled();
    await expect(runButton).toBeEnabled();
  });

  test('runs, views memory, jumps via cross-file diagnostic link, and persists a multi-file program', async ({
    page,
  }) => {
    const addFile = async (name: string, code: string) => {
      await page.getByRole('button', { name: 'Add file' }).click();
      await page.getByRole('textbox', { name: 'New file name' }).fill(name);
      await page.getByRole('button', { name: 'Create' }).click();
      await setCode(page, code);
    };

    await addFile(
      'math_util.h',
      '#ifndef MATH_UTIL_H\n#define MATH_UTIL_H\nint compute(int x);\n#endif\n',
    );
    await addFile(
      'math_util.c',
      '#include "math_util.h"\nint compute(int x) {\nreturn 100 / x;\n}\n',
    );
    await page.getByRole('tab', { name: 'main.c' }).click();
    await setCode(
      page,
      '#include <stdio.h>\n#include "math_util.h"\nint main(void) {\nprintf("ok=%d\\n", compute(5));\nreturn 0;\n}\n',
    );

    await page.getByRole('button', { name: 'Run' }).click();
    await expect(consoleRegion(page).locator('.overflow-auto')).toHaveText(
      'ok=20\nProgram exited with status 0.',
    );

    await page.getByRole('button', { name: 'Memory' }).click();
    const dialog = page.getByRole('dialog', { name: 'Memory view' });
    await expect(dialog).toBeVisible();
    for (const name of ['main.c', 'math_util.h', 'math_util.c']) {
      await expect(dialog.getByRole('tab', { name })).toBeVisible();
    }
    await expect(dialog.getByRole('tab', { name: 'main.c' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(dialog).toContainText('main.c:4');

    await dialog.getByRole('button', { name: 'Step forward' }).click();
    await expect(dialog.getByRole('tab', { name: 'math_util.c' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(dialog.locator('footer')).toContainText('math_util.c:3:');
    await expect(dialog).toContainText('math_util.c:3');

    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toBeHidden();

    await setCode(
      page,
      '#include <stdio.h>\n#include "math_util.h"\nint main(void) {\nprintf("ok=%d\\n", compute(0));\nreturn 0;\n}\n',
    );
    await page.getByRole('button', { name: 'Run' }).click();
    await expect(consoleRegion(page)).toContainText(
      'Division by zero. math_util.c, line 3, column 8',
    );
    await page.getByRole('button', { name: 'math_util.c, line 3, column 8' }).first().click();
    await expect(page.getByRole('tab', { name: 'math_util.c' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.locator('.cm-content')).toBeFocused();
    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '');
    expect(selected).toBe('100 / x');
    await expect(page.locator('.cm-lintRange-error')).toHaveText('100 / x');

    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('playground-cc.code')))
      .toContain('math_util.c');
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('playground-cc.code')))
      .toContain('compute(0)');
    await page.reload();
    for (const name of ['main.c', 'math_util.h', 'math_util.c']) {
      await expect(page.getByRole('tab', { name })).toBeVisible();
    }
    await expect(page.getByRole('tab', { name: 'math_util.c' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.getByRole('textbox', { name: 'Code' })).toContainText('return 100 / x;');
  });
});
