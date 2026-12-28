import { experimentRequest } from "../runner/judge-llm.js";
import type { JudgeImage } from "../runner/judge-llm.js";
import { HybridError } from "./engine.js";
import type { Budget, Stage } from "./report.js";
export function liveModel(b: Budget, apiKey?: string, persist?: () => void) {
  const l = b.limits;
  return {
    calls: () => b.entries.length,
    async ask(stage: Stage, prompt: string, image?: JudgeImage) {
      const response = await experimentRequest({
        model: l.model,
        prompt,
        image,
        apiKey,
        maxTokens: l.output,
        check: (body) => {
          b.reserve(stage, body);
          persist?.();
        },
      });
      const entry = b.entries[b.entries.length - 1];
      if (response.usage) {
        const { prompt_tokens, completion_tokens } = response.usage;
        entry.usage = { prompt_tokens, completion_tokens };
        entry.estimate =
          (prompt_tokens * l.inPrice + completion_tokens * l.outPrice) / l.unit;
        if (prompt_tokens > l.input || completion_tokens > l.output)
          throw new HybridError("usage outside approved envelope");
      }
      return response.text;
    },
  };
}
