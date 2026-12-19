// Helpers for tests that meet the system file dialog (src/core/layout/file-dialog.tsx). It's
// drawn on the desktop document, so the page's own locators reach it.
//
//   await chooseInFileDialog(page, '/home/user1/notes/a.md')   // open: picks the file
//   await chooseInFileDialog(page, '/home/user1/out.csv')      // save: folder + name, replaces if asked
//   await chooseInFileDialog(page, '/home/user1/pictures')     // folder: chooses the folder
//   await cancelFileDialog(page)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Waits for the dialog to be open and placed; returns its mode ('open' | 'save' | 'folder') or null. */
export async function waitForFileDialog(page, timeout = 10000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        const mode = await page.evaluate(() => {
            const d = document.querySelector('.wos-file-dialog');
            return d && d.style.visibility !== 'hidden' ? d.getAttribute('data-mode') : null;
        }).catch(() => null);
        if (mode) return mode;
        await sleep(100);
    }
    return null;
}

export const fileDialogOpen = (page) => page.evaluate(() => !!document.querySelector('.wos-file-dialog')).catch(() => false);

/** Waits for the dialog to go away; true if it did. */
export async function waitFileDialogClosed(page, timeout = 5000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        if (!(await fileDialogOpen(page))) return true;
        await sleep(100);
    }
    return false;
}

const click = (page, selector) => page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el || el.disabled) return false;
    el.click();
    return true;
}, selector);

/**
 * Answers the open dialog with `path`, the way a user would: types it into the path field and
 * presses Enter, then confirms (save and folder modes) and accepts Replace if asked.
 * Returns true once the dialog has closed.
 */
export async function chooseInFileDialog(page, path, { replace = true, timeout = 10000 } = {}) {
    const mode = await waitForFileDialog(page, timeout);
    if (!mode) throw new Error('no file dialog appeared');
    const filter = page.locator('.wos-file-dialog .fd-filter');
    await filter.fill(path);
    await filter.press('Enter');
    await sleep(150);
    if (mode !== 'open' && (await fileDialogOpen(page))) {
        await click(page, '.wos-file-dialog [data-action="confirm"]');
        await sleep(150);
        if (await page.locator('.wos-file-dialog [data-action="replace"]').count()) {
            await click(page, `.wos-file-dialog [data-action="${replace ? 'replace' : 'keep'}"]`);
        }
    }
    const closed = await waitFileDialogClosed(page, 3000);
    if (!closed) {
        const err = await page.locator('.wos-file-dialog .fd-error').textContent().catch(() => '');
        throw new Error(`the file dialog stayed open${err ? `: ${err}` : ''}`);
    }
    return true;
}

/** Cancels the open dialog (its Cancel button). */
export async function cancelFileDialog(page) {
    if (!(await waitForFileDialog(page, 5000))) return false;
    await click(page, '.wos-file-dialog [data-action="cancel"]');
    return waitFileDialogClosed(page);
}

/** The rows the dialog shows: [{ name, path, kind, dim, selected }]. */
export const fileDialogRows = (page) => page.evaluate(() => [...document.querySelectorAll('.wos-file-dialog .fd-row[data-path]')].map((r) => ({
    name: r.querySelector('.fd-row-name')?.textContent || '',
    path: r.getAttribute('data-path'),
    kind: r.getAttribute('data-kind'),
    dim: r.classList.contains('dim'),
    selected: r.classList.contains('selected'),
})));
