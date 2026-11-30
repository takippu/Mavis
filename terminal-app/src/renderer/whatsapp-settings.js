'use strict';

(function () {
  const MT = (window.MT = window.MT || {});
  const create = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
  };

  MT.whatsAppSettings = {
    render(host) {
      let phase = '';
      let busy = false;
      let loadingChats = false;
      let chatRevision = 0;
      let chats = [];
      let monitorDirty = false;
      let savingMonitor = false;
      let count = 0;
      let qrSource;
      let controlAction = 'start';
      const pendingEdits = new Set();
      const checkboxes = new Map();
      const connection = create('div', 'ws-wa-connection');
      const connectionState = create('strong', '', 'Checking WhatsApp…');
      connectionState.setAttribute('role', 'status');
      const control = create('button', 'ws-button ws-settings-primary');
      control.type = 'button';
      control.hidden = true;
      connection.append(connectionState, control);
      const instructions = create('p', 'ws-settings-help', 'Changes apply as you tick. When Mavis reads a chat, its text can appear in your Codex conversation.');
      const pairing = create('div', 'ws-wa-pair');
      pairing.hidden = true;
      const qr = create('img', 'ws-wa-qr');
      qr.width = qr.height = 240;
      qr.alt = 'WhatsApp Linked Devices pairing QR code';
      pairing.append(qr, create('p', 'ws-settings-help', 'On your phone, open WhatsApp, go to Linked Devices, and choose Link a device. Scan this code.'));
      const picker = create('div', 'ws-wa-picker');
      picker.hidden = true;
      const toolbar = create('div', 'ws-wa-toolbar');
      const search = create('input', 'ws-input');
      search.type = 'search';
      search.placeholder = 'Search chats';
      search.setAttribute('aria-label', 'Search WhatsApp chats');
      const filter = create('select', 'ws-input ws-wa-filter');
      filter.setAttribute('aria-label', 'Filter WhatsApp chats');
      for (const [value, title] of [['all', 'All chats'], ['allowed', 'Allowed to read'], ['monitored', 'Monitored']]) {
        const option = create('option', '', title);
        option.value = value;
        filter.append(option);
      }
      const reload = create('button', 'ws-button', 'Refresh');
      reload.type = 'button';
      toolbar.append(search, filter, reload);
      const monitoring = create('section', 'ws-wa-monitor');
      monitoring.setAttribute('aria-labelledby', 'ws-wa-monitor-title');
      const monitorTitle = create('h3', '', 'Client message alerts');
      monitorTitle.id = 'ws-wa-monitor-title';
      const monitorStatus = create('p', 'ws-settings-help');
      monitorStatus.setAttribute('role', 'status');
      const phone = create('input', 'ws-input');
      phone.type = 'tel';
      phone.id = 'ws-wa-alert-number';
      phone.maxLength = 32;
      phone.placeholder = '+60';
      const phoneLabel = create('label', 'ws-wa-number-label', 'Alert number');
      phoneLabel.htmlFor = phone.id;
      phoneLabel.append(phone);
      const enable = create('input');
      enable.type = 'checkbox';
      const enableLabel = create('label', 'ws-wa-monitor-enable', 'Send WhatsApp alerts');
      enableLabel.prepend(enable);
      const saveMonitor = create('button', 'ws-button ws-settings-primary', 'Save monitoring');
      saveMonitor.type = 'button';
      saveMonitor.disabled = true;
      const monitorControls = create('div', 'ws-wa-monitor-controls');
      monitorControls.append(phoneLabel, enableLabel, saveMonitor);
      monitoring.append(monitorTitle, monitorStatus, monitorControls, create('p', 'ws-settings-help',
        'Tick Monitor for the chats you want watched. Alerts include a message excerpt and a draft. Quote an alert and reply APPROVE, SEND followed by your reply, or DISMISS.'));
      const columns = create('div', 'ws-wa-columns');
      columns.setAttribute('aria-hidden', 'true');
      columns.append(create('span', '', 'Chat'), create('span', '', 'Read'), create('span', '', 'Monitor'));
      const results = create('ul', 'ws-wa-list');
      results.setAttribute('aria-label', 'WhatsApp chat permissions');
      const listState = create('p', 'ws-settings-help');
      listState.setAttribute('role', 'status');
      picker.append(monitoring, toolbar, columns, results, listState);
      const feedback = create('p', 'ws-wa-feedback');
      feedback.setAttribute('role', 'alert');
      feedback.hidden = true;
      host.append(connection, instructions, pairing, picker, feedback);

      async function request(action, fields = {}) {
        const result = await window.mavis.whatsappSettings({ action, ...fields });
        if (result?.error) throw new Error(result.error);
        return result;
      }

      function showError(message = '') {
        feedback.textContent = message;
        feedback.hidden = !message;
      }

      function updateCount() {
        const label = `Connected · ${count} ${count === 1 ? 'chat' : 'chats'} allowed`;
        if (phase === 'connected' && connectionState.textContent !== label) connectionState.textContent = label;
      }

      function drawChats() {
        results.replaceChildren();
        checkboxes.clear();
        const query = search.value.trim().toLowerCase();
        const matches = chats.filter(chat => (filter.value === 'all' || chat[filter.value]) && chat.name.toLowerCase().includes(query));
        listState.textContent = loadingChats ? 'Loading your chats…' :
          matches.length ? `${matches.length} ${matches.length === 1 ? 'chat' : 'chats'}` :
            query ? 'No matching chats.' : filter.value === 'allowed' ? 'No chats allowed yet.' :
              filter.value === 'monitored' ? 'No chats monitored yet.' : 'No available chats.';
        for (const chat of matches) {
          const row = create('li', 'ws-wa-chat');
          const copy = create('span', 'ws-wa-chat-copy');
          copy.append(create('span', 'ws-wa-chat-name', chat.name),
            create('span', 'ws-wa-chat-kind', chat.unavailable ? 'Unavailable' : chat.group ? 'Group' : 'Direct chat'));
          row.append(copy);
          for (const [property, label, action] of [
            ['allowed', 'Allow Mavis to read', 'setAllowed'],
            ['monitored', 'Monitor new messages in', 'setMonitored'],
          ]) {
            const key = chat.id + ':' + property;
            const cell = create('label', 'ws-wa-check');
            const check = create('input');
            check.type = 'checkbox';
            check.setAttribute('aria-label', label + ' ' + chat.name);
            check.checked = chat[property] === true;
            check.disabled = Boolean(chat.unavailable && !check.checked);
            if (pendingEdits.has(key)) check.setAttribute('aria-busy', 'true');
            checkboxes.set(key, check);
            cell.append(check);
            row.append(cell);
            check.onchange = async () => {
              const desired = check.checked;
              const revision = chatRevision;
              check.checked = chat[property] === true;
              if (pendingEdits.has(key) || loadingChats) return;
              pendingEdits.add(key);
              check.setAttribute('aria-busy', 'true');
              reload.disabled = true;
              showError();
              try {
                const result = await request(action, { id: chat.id, [property]: desired });
                if (revision !== chatRevision) return;
                chat[property] = result[property];
                const currentCheckbox = checkboxes.get(key);
                if (currentCheckbox) currentCheckbox.checked = result[property];
                if (property === 'allowed') { count = result.count; updateCount(); }
                if (filter.value === property && !result[property]) { drawChats(); filter.focus(); }
              } catch (error) {
                if (revision === chatRevision) showError(error.message);
              } finally {
                if (revision === chatRevision) {
                  pendingEdits.delete(key);
                  checkboxes.get(key)?.removeAttribute('aria-busy');
                  reload.disabled = pendingEdits.size > 0;
                }
              }
            };
            check.addEventListener('click', event => {
              if (pendingEdits.has(key) || loadingChats) event.preventDefault();
            });
          }
          results.append(row);
        }
      }

      function paintMonitor(state) {
        if (!state) return;
        if (!monitorDirty) {
          phone.value = state.phone ? '+' + state.phone : '';
          enable.checked = state.enabled === true;
        }
        monitorStatus.textContent = state.error || (state.active ? 'Monitoring is active.' :
          state.enabled ? 'Verifying alert number…' : 'Monitoring is off.');
      }

      async function loadChats() {
        if (loadingChats || pendingEdits.size) return;
        const revision = ++chatRevision;
        loadingChats = true;
        reload.disabled = true;
        listState.textContent = 'Loading your chats…';
        try {
          const rows = await request('chats');
          if (revision === chatRevision) chats = rows;
        } catch (error) {
          if (revision === chatRevision) showError(error.message);
        } finally {
          if (revision === chatRevision) {
            loadingChats = false;
            reload.disabled = false;
            drawChats();
          }
        }
      }

      function paint(state) {
        const previous = phase;
        phase = state.phase;
        count = state.count ?? 0;
        control.hidden = phase === 'unavailable';
        control.disabled = busy || phase === 'stopping';
        const running = ['pairing', 'starting', 'connected', 'stopping', 'error', 'disconnected'].includes(phase);
        controlAction = running && state.running !== false ? 'stop' : 'start';
        control.textContent = phase === 'stopping' ? 'Stopping…' : controlAction === 'start' ? 'Connect WhatsApp' :
          phase === 'connected' ? 'Pause access' : 'Stop reader';
        control.classList.toggle('ws-settings-primary', controlAction === 'start');
        pairing.hidden = phase !== 'pairing';
        if (!pairing.hidden && qrSource !== state.qr) { qr.src = state.qr; qrSource = state.qr; }
        if (pairing.hidden && qrSource) { qr.removeAttribute('src'); qrSource = undefined; }
        picker.hidden = phase !== 'connected';
        if (phase !== 'connected' && previous === 'connected') {
          chatRevision++;
          loadingChats = false;
          chats = [];
          pendingEdits.clear();
          checkboxes.clear();
          results.replaceChildren();
          listState.textContent = '';
          search.value = '';
          monitorDirty = false;
          saveMonitor.disabled = true;
        }
        if (phase === 'connected') {
          paintMonitor(state.monitor);
          updateCount();
          if (previous !== 'connected') void loadChats();
        } else {
          connectionState.textContent = {
            unavailable: 'Unavailable', stopped: 'Reader off', starting: 'Opening WhatsApp Web…',
            pairing: 'Ready to link', stopping: 'Pausing access…', error: 'Connection failed', disconnected: 'Disconnected',
          }[phase] || 'Connection unavailable';
        }
        if (state.message && (phase !== previous || feedback.hidden)) showError(state.message);
      }

      let refreshing = false;
      async function refresh() {
        if (refreshing || busy || savingMonitor) return;
        refreshing = true;
        try {
          const result = await request('status');
          if (!busy && !savingMonitor) paint(result);
        } catch (error) {
          if (!busy) showError(error.message);
        } finally {
          refreshing = false;
        }
      }
      control.onclick = async () => {
        if (busy) return;
        const action = controlAction;
        busy = true;
        control.disabled = true;
        showError();
        try { paint(await request(action)); } catch (error) { showError(error.message); }
        finally { busy = false; control.disabled = phase === 'stopping'; }
      };
      search.oninput = drawChats;
      filter.onchange = drawChats;
      function editMonitor() { monitorDirty = true; saveMonitor.disabled = savingMonitor; }
      phone.oninput = editMonitor;
      enable.onchange = editMonitor;
      saveMonitor.onclick = async () => {
        if (savingMonitor) return;
        savingMonitor = true;
        phone.disabled = enable.disabled = saveMonitor.disabled = true;
        showError();
        try {
          const result = await request('monitorConfig', { phone: phone.value, enabled: enable.checked });
          monitorDirty = false;
          paintMonitor(result);
        } catch (error) {
          showError(error.message);
        } finally {
          savingMonitor = false;
          phone.disabled = enable.disabled = false;
          saveMonitor.disabled = !monitorDirty;
        }
      };
      reload.onclick = () => { showError(); void loadChats(); };
      void refresh();
      const timer = setInterval(() => {
        if (!host.isConnected) { clearInterval(timer); return; }
        void refresh();
      }, 1500);
    },
  };
})();
