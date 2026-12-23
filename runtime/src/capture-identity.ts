import { sha256 } from "./util.js";

const CORRECTION_MARKERS = [
  "不对",
  "错了",
  "纠正",
  "应该是",
  "实际上",
  "你记错了",
  "正确的是",
  "以后按",
  "不是这样",
  "remember this",
  "correction",
  "that's wrong",
];

type JsonObject = Record<string, unknown>;

export function directCorrection(event: string, payload: JsonObject): boolean {
  if (event !== "UserPromptSubmit") return false;
  const content = ["prompt", "user_prompt", "message", "text"]
    .map((key) => (typeof payload[key] === "string" ? payload[key] : ""))
    .join("\n")
    .toLocaleLowerCase();
  return CORRECTION_MARKERS.some((marker) => content.includes(marker));
}

// Early v2 prompt captures sorted keys with the producer's locale. Verify this
// exact older encoding only for native Hook events. Never accept arbitrary key
// ordering, or apply this compatibility path to exchange or remembered data.
function priorHookValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(priorHookValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as JsonObject)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, priorHookValue(item)]),
    );
  }
  return value;
}

export function priorHookId(material: JsonObject): string | undefined {
  if (material.capture_schema_version !== 2 || material.event_type === "BusinessWikiRemember") return undefined;
  const agent = (material.payload as JsonObject | undefined)?._business_wiki_agent;
  if (agent !== "codex" && agent !== "traex" && agent !== "claude") return undefined;
  return `evt-${sha256(JSON.stringify(priorHookValue(material))).slice(0, 24)}`;
}
