/** Keep native form values/events while rendering the popup in the application theme. */
export function setupThemedSelects() {
  const refreshers: (() => void)[] = [];
  let closeActive: (() => void) | undefined;
  document.querySelectorAll<HTMLSelectElement>('select').forEach((select) => {
    const shell = document.createElement('div');
    shell.className = 'themed-select';
    select.before(shell);
    shell.append(select);
    select.hidden = true;
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'themed-select-trigger';
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    const label = select.labels?.[0]?.querySelector('span');
    if (label) {
      label.id ||= `${select.id}-label`;
      trigger.setAttribute('aria-labelledby', label.id);
    }
    const list = document.createElement('div');
    list.id = `${select.id}-listbox`;
    list.className = 'themed-select-list';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', label?.textContent || '选项');
    list.hidden = true;
    trigger.setAttribute('aria-controls', list.id);
    shell.append(trigger);
    document.body.append(list);
    let active = -1;
    let opened = false;
    let prefix = '';
    let typedAt = 0;
    const available = () => Array.from(select.options).map((option, index) => ({ option, index }))
      .filter(({ option }) => !option.disabled && !option.hidden);
    const close = () => {
      opened = false;
      list.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      trigger.removeAttribute('aria-activedescendant');
      if (closeActive === close) closeActive = undefined;
    };
    const highlight = (index: number) => {
      active = index;
      Array.from(list.children).forEach((node, i) => node.classList.toggle('is-active', i === active));
      const node = list.children[active] as HTMLElement | undefined;
      if (node) {
        trigger.setAttribute('aria-activedescendant', node.id);
        const top = node.offsetTop;
        if (top < list.scrollTop) list.scrollTop = top;
        else if (top + node.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + node.offsetHeight - list.clientHeight;
      }
    };
    const choose = (index: number) => {
      const option = select.options[index];
      if (!option || option.disabled || option.hidden || select.disabled) return;
      const changed = select.selectedIndex !== index;
      select.selectedIndex = index;
      close();
      refresh();
      trigger.focus();
      if (changed) {
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
    };
    const refresh = () => {
      // Data reloads can move the trigger; discard an obsolete popup position.
      if (opened) close();
      trigger.textContent = select.selectedOptions[0]?.textContent || '请选择';
      trigger.disabled = select.disabled;
      if (select.disabled) close();
      list.replaceChildren(...Array.from(select.options).map((option, index) => {
        const node = document.createElement('div');
        node.id = `${list.id}-${index}`;
        node.className = 'themed-select-option';
        node.setAttribute('role', 'option');
        node.setAttribute('aria-selected', String(option.selected));
        node.setAttribute('aria-disabled', String(option.disabled));
        node.hidden = option.hidden;
        node.textContent = option.textContent;
        node.addEventListener('pointerdown', (event) => event.preventDefault());
        node.addEventListener('click', () => choose(index));
        node.addEventListener('pointermove', () => { if (!option.disabled) highlight(index); });
        return node;
      }));
      if (opened) highlight(active);
    };
    const open = () => {
      if (select.disabled) return;
      closeActive?.();
      refresh();
      list.hidden = false;
      opened = true;
      closeActive = close;
      trigger.setAttribute('aria-expanded', 'true');
      const rect = trigger.getBoundingClientRect();
      const below = innerHeight - rect.bottom - 12;
      const above = rect.top - 12;
      const upwards = below < Math.min(list.scrollHeight, 240) && above > below;
      list.style.position = 'fixed';
      list.style.left = `${rect.left}px`;
      list.style.width = `${rect.width}px`;
      list.style.maxHeight = `${Math.max(40, Math.min(240, upwards ? above : below))}px`;
      list.style.top = upwards ? 'auto' : `${rect.bottom + 6}px`;
      list.style.bottom = upwards ? `${innerHeight - rect.top + 6}px` : 'auto';
      highlight(available().find(({ index }) => index === select.selectedIndex)?.index ?? available()[0]?.index ?? -1);
    };
    trigger.addEventListener('click', () => opened ? close() : open());
    trigger.addEventListener('keydown', (event) => {
      if (event.key === 'Tab') { close(); return; }
      if (event.key === 'Escape') {
        if (opened) { event.preventDefault(); event.stopPropagation(); close(); }
        return;
      }
      if (['Enter', ' '].includes(event.key)) {
        event.preventDefault();
        if (opened) choose(active); else open();
        return;
      }
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const wasOpen = opened;
        if (!opened) open();
        const items = available();
        const position = items.findIndex(({ index }) => index === active);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
          : !wasOpen ? position : Math.max(0, Math.min(items.length - 1, position + (event.key === 'ArrowDown' ? 1 : -1)));
        if (items[next]) highlight(items[next].index);
        return;
      }
      if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        if (!opened) open();
        prefix = Date.now() - typedAt > 700 ? event.key : prefix + event.key;
        typedAt = Date.now();
        const match = available().find(({ option }) => option.text.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase()));
        if (match) highlight(match.index);
      }
    });
    trigger.addEventListener('blur', close);
    select.addEventListener('change', refresh);
    select.form?.addEventListener('reset', () => setTimeout(refresh));
    new MutationObserver(refresh).observe(select, { subtree: true, childList: true, characterData: true, attributes: true });
    refreshers.push(refresh);
    refresh();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!(event.target instanceof Element) || !event.target.closest('.themed-select, .themed-select-list')) closeActive?.();
  });
  window.addEventListener('resize', () => closeActive?.());
  document.addEventListener('scroll', (event) => {
    if (!(event.target instanceof Element) || !event.target.closest('.themed-select-list')) closeActive?.();
  }, true);
  return () => refreshers.forEach((refresh) => refresh());
}
