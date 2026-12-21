function deliveryText(d) {
  if (!d) return "还没有可核对的入库记录";
  return `已采集 ${d.collected} · 已整理 ${d.compiled} · 已发布引用 ${d.published ?? "待核对"} · 原文可搜 ${d.raw_indexed} · 知识可搜 ${d.page_indexed ?? "待核对"}`;
}
export {
  deliveryText as d
};
