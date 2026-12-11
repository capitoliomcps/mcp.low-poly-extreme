export function attachProjectPicker({ panel, call, currentProject, onOpen, onChange }) {
  let location;
  let formLocation;
  let selectedParent;
  let selectedDisplay;
  let explicitParent;
  let explicitDisplay;
  let directory;
  let formRequest = 0;
  let folderRequest = 0;
  let timer;
  let shownSetup = false;
  let saving = false;
  let disposed = false;
  const dialog = panel['folder-picker'];
  const field = panel['project-id'];

  function error(text = '') {
    panel['project-error'].textContent = text;
    panel['project-error'].hidden = !text;
  }

  function showDestination() {
    const name = field.value;
    const destination = selectedDisplay?.replace(/\/$/, '') + '/' + name;
    panel['project-folder'].textContent = selectedDisplay || 'Escolha uma pasta';
    panel['project-folder-note'].textContent = formLocation?.has_content
      ? 'Projeto existente em ' + formLocation.display_folder + '. O local é mantido para preservar os arquivos.'
      : selectedDisplay ? 'A pasta do projeto será ' + destination : 'Escolha o local antes de começar.';
    panel['choose-project-folder'].disabled = saving || !formLocation || formLocation.has_content;
    panel['open-project'].disabled = saving || !formLocation || !field.checkValidity() || !selectedParent;
    panel['open-project'].textContent = saving ? 'Preparando…' : formLocation?.has_content ? 'Abrir projeto' : 'Começar projeto';
  }

  async function readLocation() {
    const request = ++formRequest;
    formLocation = undefined;
    selectedParent = explicitParent;
    selectedDisplay = explicitDisplay;
    error();
    showDestination();
    if (!field.checkValidity()) return;
    try {
      const result = await call('get_low_poly_project_location', { project: field.value });
      if (disposed || request !== formRequest) return;
      formLocation = result;
      const existing = result.has_content || result.configured;
      selectedParent = existing ? result.parent_folder : explicitParent || result.parent_folder;
      selectedDisplay = existing ? result.display_parent_folder : explicitDisplay || result.display_parent_folder;
      showDestination();
    } catch (failure) {
      if (request === formRequest && !disposed) error(failure.message);
    }
  }

  function openForm() {
    explicitParent = explicitDisplay = undefined;
    panel['project-form'].hidden = false;
    panel.project.setAttribute('aria-expanded', 'true');
    field.value = currentProject() || 'meu-projeto';
    void readLocation();
    field.focus();
  }

  function folderStatus(text = '', failure = false) {
    panel['folder-status'].hidden = !text;
    panel['folder-status'].textContent = text;
    panel['folder-status'].dataset.error = String(failure);
  }

  function folderButton(entry, root = false) {
    const button = document.createElement('button');
    button.type = 'button';
    if (root) button.className = 'secondary-button';
    else {
      const icon = document.createElement('span');
      icon.className = 'icon folder';
      icon.setAttribute('aria-hidden', 'true');
      button.append(icon);
    }
    const name = document.createElement('span');
    name.textContent = entry.name;
    button.append(name);
    button.title = entry.display_path || entry.path;
    if (!root) {
      const arrow = document.createElement('span');
      arrow.className = 'chevron';
      arrow.setAttribute('aria-hidden', 'true');
      button.append(arrow);
    }
    button.addEventListener('click', () => void browse(entry.path));
    return button;
  }

  async function browse(folder, fallback = false) {
    const request = ++folderRequest;
    directory = undefined;
    panel['folder-use'].disabled = true;
    panel['folder-parent'].disabled = true;
    panel['folder-list'].replaceChildren();
    folderStatus('Carregando pastas…');
    try {
      const result = await call('list_low_poly_folders', folder ? { folder } : {});
      if (disposed || request !== folderRequest || !dialog.open) return;
      directory = result;
      panel['folder-path'].value = result.display_folder;
      panel['folder-current-name'].textContent = result.display_folder;
      panel['folder-parent'].disabled = !result.parent;
      panel['folder-roots'].replaceChildren(...result.roots.map(root => folderButton(root, true)));
      panel['folder-list'].replaceChildren(...result.folders.map(entry => {
        const row = document.createElement('li');
        row.append(folderButton(entry));
        return row;
      }));
      panel['folder-use'].disabled = !result.writable;
      folderStatus(!result.writable ? 'Escolha uma pasta em que você possa salvar arquivos.' : result.folders.length ? '' : 'Esta pasta não contém outras pastas.');
    } catch (failure) {
      if (fallback && folder && request === folderRequest && !disposed && dialog.open) {
        await browse();
        return;
      }
      if (request === folderRequest && !disposed && dialog.open) folderStatus(failure.message, true);
    }
  }

  panel.project.addEventListener('click', () => {
    if (panel['project-form'].hidden) openForm();
    else {
      panel['project-form'].hidden = true;
      panel.project.setAttribute('aria-expanded', 'false');
    }
  });
  field.addEventListener('input', () => {
    clearTimeout(timer);
    formRequest += 1;
    formLocation = undefined;
    selectedParent = explicitParent;
    selectedDisplay = explicitDisplay;
    showDestination();
    timer = setTimeout(readLocation, 250);
  });
  panel['choose-project-folder'].addEventListener('click', () => {
    dialog.showModal();
    void browse(selectedParent, true);
  });
  panel['folder-parent'].addEventListener('click', () => {
    if (directory?.parent) void browse(directory.parent);
  });
  panel['folder-path-form'].addEventListener('submit', event => {
    event.preventDefault();
    void browse(panel['folder-path'].value.trim());
  });
  panel['folder-cancel'].addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { folderRequest += 1; });
  panel['folder-use'].addEventListener('click', () => {
    if (!directory?.writable) return;
    selectedParent = directory.folder;
    selectedDisplay = directory.display_folder;
    explicitParent = selectedParent;
    explicitDisplay = selectedDisplay;
    showDestination();
    dialog.close();
  });
  panel['project-form'].addEventListener('submit', async event => {
    event.preventDefault();
    if (saving || panel['open-project'].disabled) return;
    const name = field.value;
    const parent = selectedParent;
    saving = true;
    field.disabled = true;
    error();
    showDestination();
    try {
      const result = formLocation.has_content ? formLocation : await call('configure_low_poly_project', { project: name, parent_folder: parent });
      if (disposed) return;
      await onOpen(name, result);
      panel['project-form'].hidden = true;
      panel.project.setAttribute('aria-expanded', 'false');
      panel.project.focus();
    } catch (failure) {
      if (!disposed) error(failure.message);
    } finally {
      saving = false;
      field.disabled = false;
      showDestination();
    }
  });

  return {
    get ready() { return Boolean(location?.configured || location?.has_content); },
    get folder() { return location?.display_folder; },
    update(value) {
      if (!value || value.project !== currentProject()) return;
      location = value;
      panel.project.title = value.display_folder;
      if (!shownSetup && !this.ready) {
        shownSetup = true;
        openForm();
      }
      onChange();
    },
    reset() {
      location = undefined;
      shownSetup = false;
    },
    dispose() {
      disposed = true;
      formRequest += 1;
      folderRequest += 1;
      clearTimeout(timer);
      if (dialog.open) dialog.close();
    },
  };
}
