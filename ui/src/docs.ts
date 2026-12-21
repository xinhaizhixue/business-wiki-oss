(() => {
  "use strict";

  const searchInput = document.querySelector<HTMLInputElement>("#docsSearch")!;
  const searchForm = document.querySelector<HTMLFormElement>("#docsSearchForm")!;
  const searchStatus = document.querySelector<HTMLElement>("#searchStatus")!;
  const sections = Array.from(document.querySelectorAll<HTMLElement>("[data-doc-section]"));
  const navLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>("[data-nav-link]"));
  const noResults = document.querySelector<HTMLElement>("#noResults")!;
  const clearSearch = document.querySelector<HTMLButtonElement>("#clearSearch")!;
  const docsContent = document.querySelector<HTMLElement>("#docsContent")!;
  const mobileMenu = document.querySelector<HTMLButtonElement>("#mobileMenu")!;
  const sidebar = document.querySelector<HTMLElement>("#docsSidebar")!;
  const sidebarScrim = document.querySelector<HTMLElement>("#sidebarScrim")!;
  const copyToast = document.querySelector<HTMLElement>("#copyToast")!;
  const workspace = new URLSearchParams(window.location.search).get("workspace");
  if (workspace) {
    document.querySelectorAll<HTMLAnchorElement>('a[href="/"]').forEach((link) => {
      link.href = `/?workspace=${encodeURIComponent(workspace)}`;
    });
  }

  function normalize(value: unknown): string {
    return String(value || "").toLocaleLowerCase("zh-CN").replace(/\s+/g, " ").trim();
  }

  function setActiveLink(id: string): void {
    navLinks.forEach((link) => {
      const active = link.getAttribute("href") === `#${id}`;
      link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    });
  }

  function applySearch(): void {
    const query = normalize(searchInput.value);
    let visible = 0;
    sections.forEach((section) => {
      const match = !query || normalize(section.textContent).includes(query);
      section.classList.toggle("filtered-out", !match);
      const link = navLinks.find((item) => item.getAttribute("href") === `#${section.id}`);
      if (link) link.hidden = !match;
      if (match) visible += 1;
    });
    noResults.hidden = visible !== 0;
    docsContent.hidden = visible === 0;
    searchStatus.textContent = query ? `找到 ${visible} 个相关章节` : `共 ${sections.length} 个章节`;
    if (query && visible) {
      const first = sections.find((section) => !section.classList.contains("filtered-out"));
      if (first) setActiveLink(first.id);
    } else if (!query && window.location.hash) {
      setActiveLink(window.location.hash.slice(1));
    }
  }

  function clearSearchValue(): void {
    searchInput.value = "";
    applySearch();
    searchInput.focus();
  }

  searchForm.addEventListener("submit", (event) => event.preventDefault());
  searchInput.addEventListener("input", applySearch);
  clearSearch.addEventListener("click", clearSearchValue);

  document.addEventListener("keydown", (event) => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    const typing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target?.isContentEditable;
    if (event.key === "/" && !typing) {
      event.preventDefault();
      searchInput.focus();
    }
    if (event.key === "Escape") {
      if (searchInput.value && document.activeElement === searchInput) clearSearchValue();
      closeMenu();
    }
  });

  function openMenu(): void {
    sidebar.classList.add("open");
    sidebarScrim.hidden = false;
    mobileMenu.setAttribute("aria-expanded", "true");
    document.body.classList.add("menu-open");
    sidebar.querySelector("a")?.focus();
  }

  function closeMenu(): void {
    sidebar.classList.remove("open");
    sidebarScrim.hidden = true;
    mobileMenu.setAttribute("aria-expanded", "false");
    document.body.classList.remove("menu-open");
  }

  mobileMenu.addEventListener("click", () => {
    if (sidebar.classList.contains("open")) closeMenu();
    else openMenu();
  });
  sidebarScrim.addEventListener("click", closeMenu);
  navLinks.forEach((link) => {
    link.addEventListener("click", () => {
      setActiveLink(link.getAttribute("href")?.slice(1) ?? "");
      closeMenu();
    });
  });

  async function copyText(text: string): Promise<void> {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const copied = document.execCommand("copy");
    textarea.remove();
    if (!copied) throw new Error("copy unavailable");
  }

  let toastTimer = 0;
  function showToast(message: string): void {
    window.clearTimeout(toastTimer);
    copyToast.textContent = message;
    copyToast.classList.add("visible");
    toastTimer = window.setTimeout(() => copyToast.classList.remove("visible"), 1800);
  }

  document.querySelectorAll<HTMLButtonElement>("[data-copy-target]").forEach((button) => {
    button.addEventListener("click", async () => {
      const source = document.getElementById(button.dataset.copyTarget ?? "");
      if (!source) return;
      try {
        await copyText(source.innerText.replace(/\u00a0/g, " ").trim());
        const previous = button.textContent;
        button.textContent = "已复制";
        button.classList.add("copied");
        showToast("命令已复制到剪贴板");
        window.setTimeout(() => {
          button.textContent = previous;
          button.classList.remove("copied");
        }, 1500);
      } catch (_error) {
        showToast("复制失败，请手动选择代码");
      }
    });
  });

  function syncActiveFromScroll(): void {
    if (searchInput.value) return;
    const marker = Math.min(
      260,
      Math.max(170, window.innerHeight * 0.3),
    );
    const passed = sections.filter((section) => {
      const rect = section.getBoundingClientRect();
      return rect.top <= marker && rect.bottom > 0;
    });
    const current = passed.at(-1) || sections.find((section) => {
      return section.getBoundingClientRect().bottom > marker;
    });
    if (current) setActiveLink(current.id);
  }

  if ("IntersectionObserver" in window) {
    const observer = new IntersectionObserver(syncActiveFromScroll, {
      rootMargin: "0px 0px -65% 0px",
      threshold: [0, 0.01],
    });
    sections.forEach((section) => observer.observe(section));
  }

  let scrollFrame = 0;
  window.addEventListener("scroll", () => {
    if (scrollFrame) return;
    scrollFrame = window.requestAnimationFrame(() => {
      scrollFrame = 0;
      syncActiveFromScroll();
    });
  }, { passive: true });

  window.addEventListener("hashchange", () => {
    const id = window.location.hash.slice(1);
    if (id) setActiveLink(id);
  });
  window.addEventListener("resize", () => {
    if (window.innerWidth > 850) closeMenu();
  });

  const initialId = window.location.hash.slice(1);
  setActiveLink(sections.some((section) => section.id === initialId) ? initialId : sections[0]?.id);
  applySearch();
})();
