import { answerQuestion, type ChatAnswer, type ImageInput, type PhotoAccess } from "./chat.js";
import { createChatModel } from "./bedrock.js";
import {
  APPLE_WORKOUT_FACTS_SQL,
  FACTS_SQL,
  formatAppleWorkoutFacts,
  formatAppleSleepVitals,
  formatFacts,
  appleTrendSql,
  needsAppleWorkoutFacts,
} from "./facts.js";
import { athenaRunner } from "./query.js";

/** The one question path: verified figures + earlier turns + the question, through the model and the checked queries. */
export function makeAsk(opts: { modelId: string; workgroup: string; database: string; ownerNotes?: () => Promise<string>; photos?: PhotoAccess }) {
  const runQuery = athenaRunner({ workgroup: opts.workgroup, database: opts.database });
  return async (question: string, context: string, images: ImageInput[] = [], photoIds: string[] = []): Promise<ChatAnswer> => {
    const block = formatFacts(await runQuery(FACTS_SQL));
    const appleSql = appleTrendSql(question);
    const appleBlock = appleSql ? formatAppleSleepVitals(await runQuery(appleSql)) : "";
    const workoutBlock = needsAppleWorkoutFacts(question)
      ? formatAppleWorkoutFacts(await runQuery(APPLE_WORKOUT_FACTS_SQL))
      : "";
    const notes = opts.ownerNotes ? await opts.ownerNotes().catch(() => "") : "";
    return answerQuestion(question, {
      callModel: createChatModel(opts.modelId, undefined, { verifiedAppleFacts: Boolean(appleBlock || workoutBlock) }),
      runQuery,
      appleTrendFactsProvided: Boolean(appleBlock || workoutBlock),
      ...(opts.photos ? { photos: opts.photos } : {}),
    }, [block, appleBlock, workoutBlock, notes, context].filter(Boolean).join("\n\n"), images, photoIds);
  };
}
