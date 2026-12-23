// Unsaved edits, kept per file so moving between files or views never loses text.

const drafts = new Map();

export const getDraft = (path) => drafts.get(path);
export const setDraft = (path, text, baseSha256) => drafts.set(path, { text, baseSha256 });
export const dropDraft = (path) => drafts.delete(path);
export const draftCount = () => drafts.size;

/** Choices worth keeping while the page is open, and not worth a warning when it closes. */
export const TRANSIENT = 'choice:';

addEventListener('beforeunload', (event) => {
  if ([...drafts.keys()].some((key) => !key.startsWith(TRANSIENT))) event.preventDefault();
});
