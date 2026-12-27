// Unsaved edits, kept per file so moving between files or views never loses text.

const drafts = new Map();

export const getDraft = (path) => drafts.get(path);
export const setDraft = (path, text, baseSha256) => drafts.set(path, { text, baseSha256 });
export const dropDraft = (path) => drafts.delete(path);
export const hasDraftPrefix = (prefix) => [...drafts.keys()].some((key) => key.startsWith(prefix));
export const dropDraftPrefix = (prefix) => {
  for (const key of [...drafts.keys()]) if (key.startsWith(prefix)) drafts.delete(key);
};
export const moveDraftPrefix = (fromPrefix, toPrefix) => {
  for (const [key, value] of [...drafts.entries()]) {
    if (!key.startsWith(fromPrefix)) continue;
    drafts.delete(key);
    drafts.set(`${toPrefix}${key.slice(fromPrefix.length)}`, value);
  }
};

/** Choices worth keeping while the page is open, and not worth a warning when it closes. */
export const TRANSIENT = 'choice:';

addEventListener('beforeunload', (event) => {
  if ([...drafts.keys()].some((key) => !key.startsWith(TRANSIENT))) event.preventDefault();
});
