// Unsaved edits, kept per file so moving between files or views never loses text.

const drafts = new Map();

export const getDraft = (path) => drafts.get(path);
export const setDraft = (path, text, baseSha256) => drafts.set(path, { text, baseSha256 });
export const dropDraft = (path) => drafts.delete(path);
export const draftCount = () => drafts.size;

addEventListener('beforeunload', (event) => {
  if (drafts.size > 0) event.preventDefault();
});
