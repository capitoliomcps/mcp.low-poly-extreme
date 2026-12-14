export function attachProjectPicker({ panel, call, currentProject, onOpen, onChange, onSetupChange }) {
  let location;
  let selectedParent;
  let selectedDisplay;
  let directory;
  let folderRequest = 0;
  let projectRequest = 0;
  let shownSetup = false;
  let saving = false;
  let disposed = false;
  const dialog = panel['folder-picker'];
  const field = panel['project-id'];
  const existing = panel['existing-project'];
  const saveAndNew = panel['save-and-new-project'];

  function error(text = '') {
    panel['project-error'].textContent = text;
    panel['project-error'].hidden = !text;
  }

  function startStatus(text = '') {
    panel['project-start-status'].textContent = text;
    panel['project-start-status'].hidden = !text;
  }

  function showDestination() {
    panel['project-folder'].textContent = selectedDisplay || 'Escolha uma pasta';
    const destination = selectedDisplay && field.value ? selectedDisplay.replace(/\/$/, '') + '/' + field.value : undefined;
    panel['project-folder-note'].textContent = destination ? 'A pasta do projeto será ' + destination
      : selectedDisplay ? 'Informe o nome do projeto.' : 'Escolha o local antes de começar.';
    field.disabled = saving || !selectedParent;
    panel['choose-project-folder'].disabled = saving;
    panel['back-to-projects'].disabled = saving;
    saveAndNew.disabled = saving;
    panel['open-project'].disabled = saving || !selectedParent || !field.checkValidity();
    panel['open-project'].textContent = saving ? 'Preparando…' : 'Começar projeto';
  }

  async function showProjects(openFolderWhenEmpty = false) {
    if (disposed || saving) return;
    shownSetup = true;
    const request = ++projectRequest;
    panel.project.setAttribute('aria-expanded', 'true');
    panel['project-start'].hidden = false;
    panel['project-form'].hidden = true;
    onSetupChange?.();
    existing.disabled = panel['resume-project'].disabled = true;
    existing.replaceChildren();
    startStatus('Carregando projetos…');
    try {
      const { projects } = await call('list_low_poly_projects', {});
      if (disposed || request !== projectRequest) return;
      existing.replaceChildren(...projects.map(location => {
        const option = document.createElement('option');
        option.value = location.project;
        option.textContent = location.project + ' · ' + location.display_folder;
        return option;
      }));
      existing.disabled = panel['resume-project'].disabled = !projects.length;
      startStatus(projects.length ? '' : 'Nenhum projeto salvo encontrado.');
      if (openFolderWhenEmpty && !projects.length) beginNew();
    } catch (failure) {
      if (!disposed && request === projectRequest) startStatus(failure.message);
    }
  }

  function beginNew() {
    if (saving || disposed) return;
    projectRequest++;
    selectedParent = selectedDisplay = undefined;
    field.value = '';
    panel.project.setAttribute('aria-expanded', 'true');
    panel['project-start'].hidden = true;
    panel['project-form'].hidden = false;
    const note = panel['project-switch-note'];
    note.hidden = !location?.has_content;
    note.textContent = location?.has_content
      ? 'As revisões aplicadas de ' + location.project + ' já estão salvas. Para guardar um rascunho aberto, aplique-o antes de trocar.'
      : '';
    error();
    showDestination();
    if (!dialog.open) dialog.showModal();
    void browse(location?.parent_folder, true);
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

  async function chooseOnMac(button, version) {
    const request = ++folderRequest;
    button.disabled = true;
    panel['folder-use'].disabled = true;
    folderStatus('Escolha a pasta no Finder do Mac conectado.');
    try {
      await call('choose_low_poly_folder_on_mac', {});
      while (!disposed && dialog.open && request === folderRequest) {
        await new Promise(resolve => setTimeout(resolve, 1500));
        if (disposed || !dialog.open || request !== folderRequest) return;
        const {finder} = await call('list_low_poly_folders', {});
        if (disposed || !dialog.open || request !== folderRequest) return;
        if (finder.version !== version) return browse(finder.selected);
        if (!finder.pending) {
          folderStatus('Nenhuma pasta adicionada. Confira o Finder e as permissões do Mac.');
          break;
        }
      }
    } catch (failure) {
      if (request === folderRequest) folderStatus(failure.message, true);
    } finally {
      button.disabled = false;
      if (request === folderRequest) panel['folder-use'].disabled = !directory?.writable;
    }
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
      if (result.finder) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'secondary-button';
        button.textContent = 'Adicionar pasta pelo Finder…';
        button.onclick = () => chooseOnMac(button, result.finder.version);
        panel['folder-roots'].prepend(button);
      }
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

  function closeSetup() {
    projectRequest++;
    panel['project-start'].hidden = true;
    panel['project-form'].hidden = true;
    panel.project.setAttribute('aria-expanded', 'false');
    onSetupChange?.();
  }

  panel.project.addEventListener('click', () => {
    if (saving) return;
    if (panel['project-start'].hidden && panel['project-form'].hidden) void showProjects();
    else closeSetup();
  });
  panel['new-project'].addEventListener('click', beginNew);
  saveAndNew.addEventListener('click', beginNew);
  panel['back-to-projects'].addEventListener('click', () => void showProjects());
  field.addEventListener('input', () => {
    error();
    showDestination();
  });
  panel['resume-project'].addEventListener('click', async () => {
    if (saving || !existing.value) return;
    const name = existing.value;
    saving = panel['resume-project'].disabled = panel['new-project'].disabled = saveAndNew.disabled = true;
    startStatus('');
    try {
      await onOpen(name);
      if (!disposed) {
        closeSetup();
        panel.preview.focus();
      }
    } catch (failure) {
      if (!disposed) startStatus(failure.message);
    } finally {
      saving = panel['resume-project'].disabled = panel['new-project'].disabled = saveAndNew.disabled = false;
    }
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
    showDestination();
    dialog.close();
    field.focus();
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
      const result = await call('configure_low_poly_project', { project: name, parent_folder: parent, create_only: true });
      if (disposed) return;
      await onOpen(name, result);
      closeSetup();
      panel.preview.focus();
    } catch (failure) {
      if (!disposed) error(failure.message);
    } finally {
      saving = false;
      field.disabled = false;
      showDestination();
    }
  });

  return {
    showProjects,
    get ready() { return Boolean(location?.configured || location?.has_content); },
    get folder() { return location?.display_folder; },
    update(value) {
      if (!value || value.project !== currentProject()) return;
      location = value;
      panel.project.title = value.display_folder;
      saveAndNew.hidden = !this.ready;
      saveAndNew.textContent = value.has_content ? 'Salvar e começar outro projeto' : 'Começar outro projeto';
      if (!shownSetup && !this.ready) {
        void showProjects(true);
      }
      onChange();
    },
    reset() {
      location = undefined;
      shownSetup = false;
      saveAndNew.hidden = true;
    },
    dispose() {
      disposed = true;
      projectRequest += 1;
      folderRequest += 1;
      if (dialog.open) dialog.close();
    },
  };
}
