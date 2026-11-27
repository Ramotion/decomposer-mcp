import { envValue } from "./env";

/**
 * Модели, которые лучше всего делят страницу на секции: сильное зрение и длинный контекст.
 * Список меняется быстрее кода, поэтому его можно переопределить через SECTION_RECOMMENDED_MODELS.
 */
export const DEFAULT_RECOMMENDED_MODELS = ["Claude Opus (latest)", "Fable 5.2", "GPT-5 (high reasoning)", "Gemini Pro (latest)"];

export function recommendedModels(): string[] {
  const raw = envValue("SECTION_RECOMMENDED_MODELS");
  const list = raw
    ? raw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
  return list.length > 0 ? list : DEFAULT_RECOMMENDED_MODELS;
}

/** Короткая версия для instructions сервера. */
export function modelAdviceShort(): string {
  return (
    "Section analysis is done by the chat model, not by this server, so the result depends on it. " +
    `Recommended models: ${recommendedModels().join(", ")}.`
  );
}

/** Предупреждение, которое модель передаёт пользователю один раз за сессию. */
export function modelNotice(): string {
  return (
    "MODEL NOTICE, shown once per session. Before presenting anything else, tell the user in their language: " +
    `"For a high-quality split into sections, switch the chat to one of these models: ${recommendedModels().join(", ")}. ` +
    "Other models are likely to give a poor result: missed or merged section boundaries and a noisy catalog." +
    '" The server cannot see or change the chat model. If you are one of the recommended models, say so in one short line instead of the warning. ' +
    "Continue with the task without waiting for an answer, and pass your model name in the model field of save_sections and save_catalog."
  );
}
