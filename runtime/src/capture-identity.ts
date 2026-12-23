import { sha256, stableJson } from "./util.js";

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

// Older v2 Hooks used the producer's collation. Use the same bounded set
// on every Worker. Deriving alternatives from the current locale could
// reinsert a previously accepted delivery after the language changes.
const priorOrders = Intl.Collator.supportedLocalesOf(["en-US", "zh-Hans", "zh-Hant", "zh-Hant-HK", "ja-JP", "ko-KR"])
  .map(locale => new Intl.Collator(locale).compare);

function priorHookValue(value: unknown, compare: (a: string, b: string) => number): unknown {
  if (Array.isArray(value)) return value.map(item => priorHookValue(item, compare));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as JsonObject)
        .sort(([left], [right]) => compare(left, right))
        .map(([key, item]) => [key, priorHookValue(item, compare)]),
    );
  }
  return value;
}

export function hookIds(material: JsonObject): string[] {
  const canonical = `evt-${sha256(stableJson(material)).slice(0, 24)}`;
  if (material.capture_schema_version !== 2 || material.event_type === "BusinessWikiRemember") return [canonical];
  const agent = (material.payload as JsonObject | undefined)?._business_wiki_agent;
  if (agent !== "codex" && agent !== "traex" && agent !== "claude") return [canonical];
  const result = new Set([canonical]);
  for (const compare of priorOrders) {
    const value = JSON.stringify(priorHookValue(material, compare));
    result.add(`evt-${sha256(value).slice(0, 24)}`);
  }
  return [...result];
}

export function identifiedTurn(event: {session_id?: string | null; payload: JsonObject}): string | null {
  const {turn_id, _business_wiki_agent: agent} = event.payload;
  if (!event.session_id || typeof turn_id !== "string" || !turn_id ||
      (agent !== "codex" && agent !== "traex" && agent !== "claude")) return null;
  return sha256(stableJson({agent, session_id: event.session_id, turn_id})).slice(0, 32);
}
