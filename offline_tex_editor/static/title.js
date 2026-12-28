// The title of the browser tab.

const APP = 'Offline TeX Editor';

// The last folder of a full path, '' for the top of a disk. Windows paths may use both separators; in a Unix path,
// which starts with a slash, a backslash is part of the name.
export function folderName(root) {
  const name = root.split(root.startsWith('/') ? '/' : /[\\/]/).filter(Boolean).pop() || '';
  return /^[a-z]:$/i.test(name) && !root.startsWith('/') ? '' : name;
}

// "● thesis - Offline TeX Editor": the dot while something is unsaved. root: the project folder, '' until it is known.
export function pageTitle(root, unsaved) {
  const name = folderName(root);
  return (unsaved ? '● ' : '') + (name ? `${name} - ` : '') + APP;
}
