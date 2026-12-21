export interface WorkspaceTarget {
  instance_id: string;
  write_target: string;
  target_name: string;
}

export interface Draft {
  title: string;
  text: string;
  kind: string;
}

export class Superseded extends Error {
  constructor() {
    super("");
  }
}

export function messageFor(error: unknown): string {
  if (error instanceof Superseded) return "";
  if (error instanceof Error && /context changed|generation changed|restart pagination/i.test(error.message))
    return "知识库已更新，请从当前版本重新搜索。";
  if (error instanceof TypeError && /fetch|load failed|network/i.test(error.message))
    return "连接中断，请检查服务后刷新重试。";
  return error instanceof Error ? error.message : "请求没有完成，请稍后重试。";
}

/** A read owns one channel until it is superseded, even across A → B → A.
 * Writes are never replayed or rerouted. Keep the original screen until they finish. */
export class WorkspaceSession {
  private reads = new Map<string, AbortController>();
  private writes = new Set<string>();
  private drafts = new Map<string, Draft>();
  private revision = 0;
  private target: WorkspaceTarget | null = null;

  get busy(): boolean {
    return this.writes.size > 0;
  }
  get epoch(): number {
    return this.revision;
  }
  get current(): WorkspaceTarget | null {
    return this.target;
  }

  cancel(channel: string): void {
    this.reads.get(channel)?.abort();
    this.reads.delete(channel);
  }

  reset(): void {
    for (const read of this.reads.values()) read.abort();
    this.reads.clear();
    this.revision++;
  }

  select(target: WorkspaceTarget, previous?: Draft): Draft {
    if (this.target && previous) this.drafts.set(this.target.write_target, previous);
    this.reset();
    this.target = { instance_id: target.instance_id, write_target: target.write_target, target_name: target.target_name };
    return this.drafts.get(target.write_target) ?? { title: "", text: "", kind: "note" };
  }

  async read(path: string, workspace: string, channel: string): Promise<Record<string, any>> {
    this.cancel(channel);
    const controller = new AbortController();
    this.reads.set(channel, controller);
    const url = new URL(path, location.origin);
    if (workspace) url.searchParams.set("workspace", workspace);
    const timer = setTimeout(() => controller.abort("timeout"), 45000);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      const payload = await response.json();
      if (this.reads.get(channel) !== controller) throw new Superseded();
      if (!response.ok) throw new Error(payload.error || `请求失败（${response.status}）`);
      if (workspace && payload.instance_id && workspace !== payload.instance_id)
        throw new Error("知识库身份不一致，请重新选择。");
      return payload;
    } catch (error) {
      if (this.reads.get(channel) !== controller) throw new Superseded();
      if (controller.signal.reason === "timeout") throw new Error("本次读取超时，请刷新重试。");
      throw new Error(messageFor(error));
    } finally {
      clearTimeout(timer);
      if (this.reads.get(channel) === controller) this.reads.delete(channel);
    }
  }

  /** Record only observations from the displayed library. An unavailable
   * counter must not block a switch, replay a write, or count a failed read. */
  observe(queryId: string, kind: "render" | "page" | "source", value: string, csrf: string): void {
    const target = this.target;
    if (!target || !csrf || !queryId || target.instance_id !== new URL(location.href).searchParams.get("workspace"))
      return;
    const url = new URL("/api/query-interaction", location.origin);
    url.searchParams.set("workspace", target.instance_id);
    void fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Business-Wiki-OSS-CSRF": csrf,
        "X-Business-Wiki-OSS-Target": target.write_target,
      },
      body: JSON.stringify({ query_id: queryId, kind, target: value }),
      signal: AbortSignal.timeout(5000),
      cache: "no-store",
    }).catch(() => {});
  }

  async write(
    path: string,
    body: BodyInit,
    contentType: string,
    csrf: string,
    workspace: string,
    owner: string,
  ): Promise<Response> {
    const target = this.target;
    if (
      !target ||
      !owner ||
      owner !== target.write_target ||
      target.instance_id !== workspace ||
      workspace !== new URL(location.href).searchParams.get("workspace") ||
      !csrf
    ) {
      throw new Error("目标知识库已变化，请保留草稿并重新选择。");
    }
    const url = new URL(path, location.origin);
    url.searchParams.set("workspace", workspace);
    const channel = url.pathname;
    if (this.writes.has(channel)) throw new Error("正在处理上一条提交，请稍候。");
    this.writes.add(channel);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": contentType,
          "X-Business-Wiki-OSS-CSRF": csrf,
          "X-Business-Wiki-OSS-Target": owner,
        },
        body,
        cache: "no-store",
        signal: AbortSignal.timeout(120000),
      });
      if (!response.ok) {
        const value = await response.json().catch(() => ({}));
        throw new Error(value.error || `请求失败（${response.status}）`);
      }
      // Keep the write lock for the whole body (including slow file exports).
      const bytes = await response.blob();
      if (this.target !== target) throw new Superseded();
      return new Response(bytes, { status: response.status, headers: response.headers });
    } catch (error) {
      if (error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError")) {
        throw new Error("未收到保存回执，草稿已保留。请先核对时间线，再决定是否重试。");
      }
      throw error;
    } finally {
      this.writes.delete(channel);
    }
  }
}

export function saveMessage(source: Record<string, unknown> | undefined, file = false): string {
  if (source?.inserted === false || source?.state === "duplicate") return "相同内容已存在，未重复添加。";
  if (source?.inserted === true) return (file ? "文件" : "资料") + "已保存到本机，正在排队整理。";
  throw new Error("未收到明确的保存结果，请核对时间线。");
}
