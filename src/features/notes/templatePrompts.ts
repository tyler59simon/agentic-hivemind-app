// The questions a template asks (OBS-2 Stage F): a queue the dialog host (`TemplateDialogs.tsx`) answers one at a time. A reply of
// null means the user cancelled, which cancels the whole insertion.
import { create } from "zustand";
import type { PromptSpec } from "./templates";

export interface PendingPrompt { id: number; spec: PromptSpec; answer: (reply: string | null) => void }

export const useTemplatePrompts = create<{ queue: PendingPrompt[] }>(() => ({ queue: [] }));

let next = 1;

/** Show one question and wait for the reply (null when cancelled). Questions asked together are shown in the order asked. */
export function askPrompt(spec: PromptSpec): Promise<string | null> {
  return new Promise((resolve) => {
    const id = next++;
    const answer = (reply: string | null) => {
      useTemplatePrompts.setState((s) => ({ queue: s.queue.filter((p) => p.id !== id) }));
      resolve(reply);
    };
    useTemplatePrompts.setState((s) => ({ queue: [...s.queue, { id, spec, answer }] }));
  });
}

/** Ask every question of a template in order. The replies in that order, or null when the user cancelled one (the rest are not asked). */
export async function askAll(specs: PromptSpec[], ask: (spec: PromptSpec) => Promise<string | null> = askPrompt): Promise<string[] | null> {
  const replies: string[] = [];
  for (const spec of specs) {
    const reply = await ask(spec);
    if (reply === null) return null;
    replies.push(reply);
  }
  return replies;
}
