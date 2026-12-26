import { esc, dateLabel } from "./display";
import { messageFor, type WorkspaceTarget } from "./workspace-session";

interface CorrectionPage {
  slug: string;
  content_hash: string;
  claims: Array<{ text: string }>;
  corrections?: Array<{ id: string; status: string; created_at: string; cited: boolean }>;
}
interface Draft {
  revision: string;
  claim: number;
  text: string;
}
type Save = (path: string, body: string, type: string, owner: string) => Promise<Response>;

const stages: Record<string, string> = {
  queued: "已登记，等待整理",
  processing: "正在核对",
  quarantined: "证据已保留，等待重试",
  done: "已处理，当前页未引用",
};

/** Keep unsent text in this tab only. A new revision requires an explicit
 * new choice of claim. An older receipt can never erase a newer draft. */
export class CorrectionEditor {
  private drafts = new Map<string, Draft>();

  mount(root: HTMLElement, target: WorkspaceTarget, page: CorrectionPage, save: Save, done: (claim: number) => void) {
    const key = JSON.stringify([target.write_target, page.slug]);
    const prior = this.drafts.get(key);
    const changed = prior && prior.revision !== page.content_hash;
    const draft = prior ?? { text: "", claim: 0, revision: page.content_hash };
    const history = (page.corrections || []).map(item => `<button type="button" class="correction-record" data-source-id="${esc(item.id)}">
      ${esc(item.cited ? "本版已引用" : stages[item.status] || "请查看处理记录")} · ${esc(dateLabel(item.created_at))} ↗</button>`).join("");
    root.innerHTML = `<details class="correction-editor" ${prior ? "open" : ""}>
      <summary>补充资料或提出纠正</summary>
      <form>
        <p>提交到 <strong>${esc(target.target_name)}</strong>。先保存为依据，审核通过后才会更新知识。请勿填写密码或令牌。</p>
        ${changed ? '<p role="alert">原草稿对应的版本已变化。请重新读过本页，再选择适用的结论。</p>' : ""}
        <label>需要核对的内容<select required>
          ${changed ? '<option disabled selected value="">请重新选择</option>' : ""}
          <option value="0">整页或补充资料</option>
          ${page.claims.map((c, i) => `<option value="${i + 1}">${i + 1} · ${esc(c.text.slice(0, 72))}</option>`).join("")}
        </select></label>
        <label>补充说明和依据<textarea maxlength="100000" required rows="4" placeholder="哪里发生了变化？从何时、什么条件下生效？请注明依据。"></textarea></label>
        <button type="submit" class="primary-button">提交复核</button>
        <p role="status" aria-live="polite"></p>
      </form>
    </details><div class="correction-history">${history}</div>`;
    const form = root.querySelector("form")!;
    const claim = form.querySelector("select")!;
    const text = form.querySelector("textarea")!;
    const status = form.querySelector<HTMLElement>("[role=status]")!;
    text.value = draft.text;
    if (!changed) claim.value = String(draft.claim);
    const remember = () => {
      if (text.value) this.drafts.set(key, {
        revision: claim.value ? page.content_hash : draft.revision, text: text.value, claim: Number(claim.value),
      });
      else this.drafts.delete(key);
    };
    text.addEventListener("input", remember);
    claim.addEventListener("change", remember);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (!claim.value || !text.value.trim()) { status.textContent = "请选择范围并填写具体内容。"; return; }
      remember();
      const current = this.drafts.get(key)!;
      const button = form.querySelector("button")!;
      text.disabled = claim.disabled = button.disabled = true;
      status.textContent = "正在保存到 " + target.target_name;
      try {
        const response = await save("/api/manage/correct", JSON.stringify({
          slug: page.slug, content_hash: current.revision, text: current.text, claim: current.claim || undefined,
        }), "application/json", target.write_target);
        const { source } = await response.json();
        if (!source?.source_id || source.correction?.hash !== current.revision || source.correction.slug !== page.slug)
          throw new Error("未能核对回执。请保留草稿并查看时间线。");
        if (this.drafts.get(key) === current) this.drafts.delete(key);
        if (source.pending) done(current.claim);
        if (!root.isConnected) return;
        text.value = "";
        claim.value = "0";
        status.textContent = source.inserted ? "已登记，等待复核。当前版本保留。" : "已有相同记录，未重复提交。";
        const link = document.createElement("button");
        link.className = "text-button";
        link.type = "button";
        link.dataset.sourceId = source.source_id;
        link.textContent = "查看原始记录 ↗";
        status.append(" ", link);
      } catch (error) { status.textContent = messageFor(error); }
      finally { text.disabled = claim.disabled = button.disabled = false; }
    });
  }
}
