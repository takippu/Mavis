'use strict';

// MT.settings — the Settings view (session-ux owns it). Section-extensible:
// other modules call MT.settings.registerSection(label, render) to add a card
// below the core form (integrations registers PM token + Map controls there).
(function () {
  const MT = (window.MT = window.MT || {});
  const sections = []; const drafts = {}; let saving = false;

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function appliesTag(applies) {
    if (applies === 'live') return null; // live settings apply immediately — no badge (only flag the ones that need a restart)
    return el('span', 'mt-field-tag', 'needs restart');
  }

  function section(id, title, description) {
    const block = el('section', 'ws-settings-section');
    block.id = 'settings-' + id;
    const heading = el('h2', '', title);
    heading.id = block.id + '-title';
    heading.tabIndex = -1;
    block.setAttribute('aria-labelledby', heading.id);
    const intro = el('div', 'ws-settings-intro');
    intro.append(heading);
    if (description) intro.append(el('p', 'ws-settings-help', description));
    const content = el('div', 'ws-settings-panel');
    block.append(intro, content);
    return { block, heading, content, title };
  }

  MT.settings = {
    registerSection(label, render, description) {
      if (typeof render === 'function') sections.push({ label, render, description });
    },

    async render(host) {
      host.replaceChildren();
      host.classList.add('ws-settings-page');
      const header = el('header', 'ws-settings-header');
      const top = el('div', 'ws-settings-titlebar');
      top.append(el('h1', 'mt-page-title', 'Settings'));
      const links = el('nav', 'ws-settings-nav');
      links.setAttribute('aria-label', 'Settings sections');
      header.append(top, links);
      host.append(header);
      const headerSize = new ResizeObserver(() => {
        if (!header.isConnected) { headerSize.disconnect(); return; }
        host.style.setProperty('--settings-header-height', header.offsetHeight + 12 + 'px');
      });
      headerSize.observe(header);
      const body = el('div', 'ws-settings-content');
      host.append(body);
      function jumpTo(entry) {
        const link = el('button', 'ws-button', entry.title);
        link.type = 'button';
        link.onclick = () => {
          entry.block.scrollIntoView({ block: 'start' });
          entry.heading.focus({ preventScroll: true });
        };
        links.append(link);
      }

      let data;
      try { data = await window.mavis.getSettings(); } catch { data = null; }
      if (!data || data.error) { body.appendChild(el('p', '', 'Could not load settings.')); const retry = el('button', 'mt-btn', 'Retry'); retry.onclick = () => MT.settings.render(host); body.appendChild(retry); return; }
      const schema = data.schema || {};
      const baseline = data.values || {}; const values = { ...baseline, ...drafts };

      // Never offer a harness that is not installed — a dead dropdown entry that spawns nothing is
      // worse than no choice at all. Fetched ONCE, up front (render() is already async and this is
      // one more await before any row paints — same pattern as the getSettings() call above), rather
      // than per-row: the row loop below is a plain synchronous for-in, and awaiting inside it would
      // risk reordering/dropping rows for no benefit since only one key needs this data.
      let harnessInstalled = [];
      try { harnessInstalled = await window.mavis.harnessAvailable(); } catch { harnessInstalled = []; }
      if (!Array.isArray(harnessInstalled)) harnessInstalled = [];

      const inputs = {};
      const groups = new Map([
        ['appearance', section('appearance', 'Appearance', 'Set the workspace theme and terminal text size.')],
        ['agents', section('agents', 'Agents & terminal', 'Choose a coding agent and how terminal sessions start.')],
        ['notifications', section('notifications', 'Notifications & daily ops', 'Manage completion sounds and your daily planning schedule.')],
        ['projects', section('projects', 'Projects & integrations', 'Set the working folders and project integrations Mavis uses.')],
      ]);
      const groupFor = key => ['appTheme', 'terminalFontSize'].includes(key) ? 'appearance' :
        /^(harness|permissionMode|autorun|claudeCommand|codexCommand)/.test(key) ? 'agents' :
          /^(notify|dailyOps)/.test(key) ? 'notifications' : 'projects';
      for (const key in schema) {
        const s = schema[key];
        // Single-harness machine (the common case today): skip the row entirely rather than show a
        // dropdown with exactly one dead-obvious choice.
        if (key === 'harness' && harnessInstalled.length < 2) continue;
        const field = el('div', 'mt-field');
        const label = el('label', 'mt-field-label', s.label || key);
        label.htmlFor = 'set-' + key;
        if (s.applies) { const tag = appliesTag(s.applies); if (tag) label.appendChild(tag); }
        field.appendChild(label);

        let input;
        if (s.type === 'weekdays') {
          // 7 toggle chips (Mon→Sun); stores a CSV of JS getDay() indices (0=Sun … 6=Sat).
          const DAYS = [['Mon', 1], ['Tue', 2], ['Wed', 3], ['Thu', 4], ['Fri', 5], ['Sat', 6], ['Sun', 0]];
          const selected = new Set(String(values[key] != null ? values[key] : (s.default || ''))
            .split(',').map((x) => parseInt(x, 10)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6));
          const group = el('div', 'mt-weekdays');
          group.setAttribute('role', 'group');
          group.setAttribute('aria-label', s.label || key);
          DAYS.forEach(([lbl, idx]) => {
            const b = el('button', 'mt-weekday' + (selected.has(idx) ? ' on' : ''), lbl);
            b.type = 'button';
            b.setAttribute('aria-pressed', selected.has(idx) ? 'true' : 'false');
            b.addEventListener('click', () => {
              if (selected.has(idx)) selected.delete(idx); else selected.add(idx);
              b.classList.toggle('on');
              b.setAttribute('aria-pressed', selected.has(idx) ? 'true' : 'false');
            });
            group.appendChild(b);
          });
          // expose `.value` (CSV) for the generic save loop; a no-op setter so the initializer below can't reset it
          Object.defineProperty(group, 'value', {
            get() { return Array.from(selected).sort((a, b) => a - b).join(','); },
            set() { /* state is driven by the chips */ },
          });
          input = group;
        } else if (Array.isArray(s.enum)) {
          // harness: only offer ids actually installed (already guaranteed >= 2 here, or the row
          // was skipped above); every other enum field is unaffected.
          const enumValues = key === 'harness' ? s.enum.filter((opt) => harnessInstalled.includes(opt)) : key === 'appTheme' ? s.enum.filter(opt => !MT.theme?.available || MT.theme.available.includes(opt) || opt === values[key]) : s.enum;
          const ddOpts = enumValues.map((opt) => ({ value: opt, label: (s.enumLabels && s.enumLabels[opt]) || opt }));
          input = MT.dropdown.create({ options: ddOpts, value: values[key], className: 'mt-field-input', ariaLabel: s.label || key });
          // live preview: app theme applies on change; Save persists it (only-save-on-Save)
          if (key === 'appTheme') input.addEventListener('change', () => { if (MT.theme && MT.theme.apply) MT.theme.apply(input.value, { animate: true }); });
          // preview the completion sound when you pick one
          if (key === 'notifySound') input.addEventListener('change', () => { if (MT.notify) { MT.notify.configure({ sound: input.value }); MT.notify.test(); } });
        } else {
          input = el('input', 'mt-field-input');
          input.type = s.type === 'number' ? 'number' : 'text';
          if (s.clamp) { input.min = s.clamp[0]; input.max = s.clamp[1]; }
          // a field whose blank state MEANS something (autorunCommand) has to say so in the box
          if (s.placeholder) input.placeholder = s.placeholder;
          if (key === 'notifyVolume') input.addEventListener('change', () => { if (MT.notify) { MT.notify.configure({ volume: input.value }); MT.notify.test(); } });
        }
        input.id = 'set-' + key;
        input.value = values[key] != null ? values[key] : '';
        field.appendChild(input);
        inputs[key] = input;
        input.addEventListener('input', () => { drafts[key] = input.value; refresh(); }); input.addEventListener('change', () => { drafts[key] = input.value; refresh(); }); if (s.type === 'weekdays') input.addEventListener('click', () => { drafts[key] = input.value; refresh(); });
        groups.get(groupFor(key)).content.append(field);
      }

      const integrations = sections.map(({ label, render, description }) => ({
        ...section(label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, ''), label, description),
        render,
      }));
      const whatsapp = integrations.find(entry => entry.title === 'WhatsApp');
      const ordered = [whatsapp, ...groups.values(), ...integrations.filter(entry => entry !== whatsapp)]
        .filter(entry => entry && (entry.render || entry.content.childElementCount));
      for (const entry of ordered) {
        body.append(entry.block);
        jumpTo(entry);
        try { entry.render?.(entry.content); } catch { entry.content.textContent = 'This setting could not be loaded.'; }
      }

      const actions = el('div', 'ws-settings-save');
      const save = el('button', 'ws-button ws-settings-primary', 'Save settings'); save.type = 'button';
      const status = el('span', 'ws-settings-save-status');
      status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
      function refresh() { const dirty = Object.keys(inputs).some(key => String(inputs[key].value) !== String(baseline[key] ?? '')); save.disabled = saving || !dirty; status.textContent = saving ? 'Saving…' : dirty ? 'Unsaved changes' : ''; }
      refresh();
      save.addEventListener('click', async () => {
        if (saving) return; saving = true; refresh();
        const patch = {};
        for (const k in inputs) if (String(inputs[k].value) !== String(baseline[k] ?? '')) patch[k] = inputs[k].value;
        try {
          const r = await window.mavis.setSettings(patch);
          if (r && r.ok) {
            for (const k in patch) { baseline[k] = r.values?.[k] ?? patch[k]; if (String(inputs[k].value) === String(patch[k])) { inputs[k].value = baseline[k]; delete drafts[k]; } }
            status.textContent = 'Settings saved';
            if (MT.theme && MT.theme.apply && patch.appTheme) MT.theme.apply(patch.appTheme, { animate: true });
            if (patch.terminalFontSize != null && MT.session && MT.session.applyTerminalSettings) MT.session.applyTerminalSettings({ fontSize: Number(baseline.terminalFontSize) });
            if (MT.notify && MT.notify.configure) MT.notify.configure({ mode: patch.notifyOnComplete, sound: patch.notifySound, volume: patch.notifyVolume });
          } else {
            status.textContent = 'Save failed. Your edits are retained; try again.';
          }
        } catch {
          status.textContent = 'Save failed. Your edits are retained; try again.';
        } finally { saving = false; save.disabled = !Object.keys(inputs).some(key => String(inputs[key].value) !== String(baseline[key] ?? '')); }
      });
      actions.appendChild(save);
      actions.appendChild(status);
      top.append(actions);
    },
  };
})();
