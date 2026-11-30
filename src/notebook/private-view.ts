// A notebook as a turn outside the summoner's place and her own thread sees it: private/ and trashed private notes
// are left out of the list, search and reads. Writes pass through unchanged; she can still keep things close from
// anywhere. A rename or remove whose source is hidden is refused as not found, so a hidden note cannot be moved into
// the open or trashed from here.

import { NotebookError, type Notebook } from "../contracts.js";
import { notebookPathOf } from "./git-notebook.js";

export function isPrivatePath(path: string): boolean {
  return path === "private" || path.startsWith("private/");
}

/** True for a note the trash holds under a private folder: trash/<day>/private or trash/<day>/private/... */
export function isTrashedPrivatePath(path: string): boolean {
  const parts = path.split("/");
  return parts.length >= 3 && parts[0] === "trash" && parts[2] === "private";
}

/** True when the notebook reads the path as private, or cannot spell it at all: a path it cannot place stays hidden. */
function hidden(path: string): boolean {
  const normal = notebookPathOf(path);
  return normal === undefined || isPrivatePath(normal) || isTrashedPrivatePath(normal);
}

/** True when a listed path, in the notebook's own spelling, is private or a trashed private note. */
function hiddenEntry(path: string): boolean {
  const normal = notebookPathOf(path) ?? path;
  return isPrivatePath(normal) || isTrashedPrivatePath(normal);
}

export function withoutPrivate(notebook: Notebook): Notebook {
  return {
    root: notebook.root,
    read: (path) => (hidden(path) ? null : notebook.read(path)),
    write: (...args) => notebook.write(...args),
    edit: (...args) => notebook.edit(...args),
    append: (...args) => notebook.append(...args),
    rename: (path, to, reason, author) => {
      // A hidden note cannot be moved from here, or the thread would learn it exists and could bring it into the open.
      if (hidden(path)) throw new NotebookError(`${notebookPathOf(path) ?? path} does not exist.`, "not_found");
      return notebook.rename(path, to, reason, author);
    },
    remove: (path, reason, author) =>
      // A hidden note cannot be trashed from here either: that would put a copy in the open trash.
      hidden(path)
        ? Promise.reject(new NotebookError(`${notebookPathOf(path) ?? path} does not exist.`, "not_found"))
        : notebook.remove(path, reason, author),
    list: (dir) => notebook.list(dir).filter((entry) => !hiddenEntry(entry.path)),
    search: (text, limit) => notebook.search(text, limit === undefined ? undefined : limit * 4).filter((hit) => !hiddenEntry(hit.path)).slice(0, limit),
    ...(notebook.lineTimes ? { lineTimes: (path: string) => (hidden(path) ? null : notebook.lineTimes?.(path) ?? null) } : {}),
  };
}
