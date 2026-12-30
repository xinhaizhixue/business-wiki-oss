import { AsyncLocalStorage } from "node:async_hooks";

export class AgentBudgetExhausted extends Error {
  readonly name = "AgentBudgetExhausted";
  constructor(readonly reason: "deadline" | "requests") {
    super("Background work deferred by " + reason + " budget");
  }
}

interface Budget {
  deadline: number;
  remaining: number;
  calls: number;
  parent: Budget | undefined;
}
const budgets = new AsyncLocalStorage<Budget>();

export function withAgentBudget<T>(deadline: number, maxCalls: number, action: (budget: Budget) => T): T {
  const parent = budgets.getStore();
  const scope = { deadline: Math.min(parent?.deadline ?? deadline, deadline), remaining: maxCalls, calls: 0, parent };
  return budgets.run(scope, () => action(scope));
}

export function remainingWorkerMs(): number {
  const budget = budgets.getStore();
  return budget ? Math.max(0, budget.deadline - Date.now()) : Infinity;
}

/** A multi-step operation may need a follow-up call before it can use a reply. */
export function requireAgentCalls(count: number): void {
  for (let current = budgets.getStore(); current; current = current.parent) {
    if (current.remaining < count) throw new AgentBudgetExhausted("requests");
  }
}

/** Reserve immediately before spawning, including validation retries. */
export function reserveAgentCall(timeoutSeconds: number): number {
  const budget = budgets.getStore();
  if (!budget) return timeoutSeconds;
  const left = Math.floor((budget.deadline - Date.now()) / 1000);
  if (left < 1) throw new AgentBudgetExhausted("deadline");
  requireAgentCalls(1);
  for (let current: Budget | undefined = budget; current; current = current.parent) {
    current.remaining--;
    current.calls++;
  }
  return Math.min(left, timeoutSeconds);
}
