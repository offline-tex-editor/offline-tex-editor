import { applyTheme } from './themes.js';
import { quitEditor, stillRunning } from './quit.js';
import { texSetup } from './setup.js';

const $ = id => document.getElementById(id);
let busy = false;
let githubLoading = false;
let githubRepositories = null;

// Follow the theme chosen in the editor without loading anything from the network.
try {
  const theme = JSON.parse(localStorage.getItem('theme'));
  applyTheme(theme);
} catch {}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

function showMessage(text, error = false) {
  const targets = [$('message'), document.querySelector('dialog[open] .dialogMessage')];
  for (const target of targets) {
    if (!target) continue;
    target.textContent = text;
    target.hidden = !text;
    target.classList.toggle('error', error);
  }
}

function setBusy(value, label = '') {
  busy = value;
  for (const control of document.querySelectorAll('button, input, select')) control.disabled = value;
  $('openZip').disabled = value || !$('zipFile').files.length;
  $('refreshGithub').disabled = value || githubLoading;
  for (const dialog of document.querySelectorAll('dialog')) dialog.setAttribute('aria-busy', String(value));
  if (label) showMessage(label);
}

for (const button of document.querySelectorAll('[data-dialog]')) {
  button.onclick = () => {
    if (busy) return;
    showMessage('');
    const dialog = $(button.dataset.dialog);
    dialog.querySelector('.dialogMessage').hidden = true;
    dialog.showModal();
    if (dialog.id === 'githubDialog' && githubRepositories === null) loadGithubRepositories();
  };
}
for (const button of document.querySelectorAll('[data-close]')) {
  button.onclick = () => { if (!busy) button.closest('dialog').close(); };
}
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
}

async function request(path, body) {
  if (busy) return;
  setBusy(true, 'Opening project…');
  try {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `Request failed (${response.status})`);
    if (result.cancelled) { showMessage('Folder selection cancelled.'); return; }
    showMessage('Project opened. Loading the editor…');
    window.location.assign('/');
  } catch (error) {
    showMessage(error.message || 'Could not open that project.', true);
  } finally {
    setBusy(false);
  }
}

function renderGithubRepositories() {
  const query = $('githubSearch').value.trim().toLowerCase();
  const repos = (githubRepositories || []).filter(repo =>
    (repo.full_name + ' ' + repo.description).toLowerCase().includes(query));
  $('githubRepos').replaceChildren();
  $('githubRepos').hidden = !repos.length;
  $('githubRepoEmpty').hidden = repos.length > 0;
  $('githubRepoEmpty').textContent = githubRepositories?.length
    ? 'No repositories match your search.' : 'No repositories are available to this GitHub account.';
  $('githubRepoStatus').textContent = query
    ? `${repos.length} of ${githubRepositories.length} repositories`
    : `${repos.length} ${repos.length === 1 ? 'repository' : 'repositories'} · Recently updated first`;
  const rows = document.createDocumentFragment();
  for (const repo of repos) {
    const row = document.createElement('li');
    row.className = 'githubRepo';
    const info = document.createElement('div');
    info.className = 'repoInfo';
    const name = document.createElement('p');
    name.className = 'repoName';
    name.textContent = repo.full_name;
    info.append(name);
    if (repo.description) {
      const description = document.createElement('p');
      description.className = 'repoDescription';
      description.textContent = repo.description;
      info.append(description);
    }
    const badges = document.createElement('div');
    badges.className = 'repoBadges';
    for (const label of [repo.private ? 'Private' : 'Public', ...(repo.archived ? ['Archived'] : [])]) {
      const badge = document.createElement('span');
      badge.className = 'repoBadge' + (label === 'Private' ? ' repoPrivate' : '');
      badge.textContent = label;
      badges.append(badge);
    }
    info.append(badges);
    const clone = document.createElement('button');
    clone.type = 'button';
    clone.className = 'repoClone';
    clone.textContent = 'Clone';
    clone.setAttribute('aria-label', `Clone and open ${repo.full_name}`);
    clone.disabled = busy;
    clone.onclick = () => request('/api/project/github', { url: repo.url, use_gh_auth: true });
    row.append(icon('github'), info, clone);
    rows.append(row);
  }
  $('githubRepos').append(rows);
}

async function loadGithubRepositories() {
  if (githubLoading || busy) return;
  githubLoading = true;
  $('refreshGithub').disabled = true;
  $('githubRepos').setAttribute('aria-busy', 'true');
  $('githubRepoStatus').classList.remove('error');
  $('githubRepoStatus').textContent = 'Loading repositories…';
  $('githubRepoEmpty').hidden = true;
  try {
    const response = await fetch('/api/project/github/repos', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not load repositories. Try refreshing the list.');
    githubRepositories = result.repositories;
    $('githubAccount').textContent = `Repositories available to @${result.account}`;
    renderGithubRepositories();
  } catch (error) {
    githubRepositories = null;
    $('githubAccount').textContent = 'Your repositories';
    $('githubRepos').replaceChildren();
    $('githubRepos').hidden = true;
    $('githubRepoStatus').textContent = error.message || 'Could not load repositories. Try refreshing the list.';
    $('githubRepoStatus').classList.add('error');
    $('githubUrlOption').open = true;
  } finally {
    githubLoading = false;
    $('githubRepos').setAttribute('aria-busy', 'false');
    $('refreshGithub').disabled = busy;
  }
}

$('refreshGithub').onclick = loadGithubRepositories;
$('githubSearch').oninput = () => {
  if (githubRepositories !== null && !githubLoading) renderGithubRepositories();
};

$('browseFolder').onclick = () => request('/api/project/folder', { dialog: true });
$('folderForm').onsubmit = event => {
  event.preventDefault();
  request('/api/project/folder', { path: $('folderPath').value.trim() });
};
$('zipFile').onchange = () => {
  const file = $('zipFile').files[0];
  $('zipName').textContent = file ? file.name : 'Choose a ZIP file, up to 46 MB.';
  $('openZip').disabled = !file || busy;
};

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) binary += String.fromCharCode(...bytes.subarray(i, i + step));
  return btoa(binary);
}

$('zipForm').onsubmit = async event => {
  event.preventDefault();
  const file = $('zipFile').files[0];
  if (!file || busy) return;
  if (file.size > 46 * 1024 * 1024) return showMessage('ZIP files must be 46 MB or smaller.', true);
  setBusy(true, 'Reading ZIP file…');
  try {
    const data = toBase64(await file.arrayBuffer());
    setBusy(false);
    await request('/api/project/zip', { name: file.name, data });
  } catch (error) {
    setBusy(false);
    showMessage(error.message || 'Could not read that ZIP file.', true);
  }
};
$('githubForm').onsubmit = event => {
  event.preventDefault();
  request('/api/project/github', { url: $('githubUrl').value.trim() });
};
$('templateForm').onsubmit = event => {
  event.preventDefault();
  request('/api/project/new', { template: $('template').value, name: $('projectName').value.trim() });
};

fetch('/api/project/status').then(response => response.json()).then(status => {
  if (!status.active) return;
  $('backEditor').hidden = false;
  $('currentProject').hidden = false;
  $('currentProject').textContent = status.root;
}).catch(() => {});

fetch('/api/project/recent').then(response => response.json()).then(({ projects = [] }) => {
  $('recentCount').textContent = projects.length;
  $('recentCount').hidden = projects.length === 0;
  $('recentEmpty').hidden = projects.length > 0;
  for (const project of projects) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'recentItem';
    button.disabled = busy;
    button.title = project.root;
    const glyph = document.createElement('span');
    glyph.className = 'recentGlyph';
    glyph.append(icon('folder'));
    const text = document.createElement('span');
    text.className = 'recentText';
    const name = document.createElement('span');
    name.className = 'recentName';
    name.textContent = project.name;
    const path = document.createElement('span');
    path.className = 'recentPath';
    path.textContent = project.root;
    text.append(name, path);
    button.append(glyph, text);
    button.onclick = () => request('/api/project/recent/open', { path: project.root });
    $('recentProjects').append(button);
  }
}).catch(() => { $('recentEmpty').querySelector('p').textContent = 'Recent projects could not be loaded.'; });

texSetup($('texSetup'));

// Saves the files of the editor's other tabs first; a file that cannot be saved keeps the editor running.
$('quitBtn').onclick = async () => {
  const why = await quitEditor();
  if (why) showMessage(stillRunning(why), true);
};
