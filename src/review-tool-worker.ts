import { executeReviewTool, SingleReviewToolRunner, type ReviewToolExecutionResult, type ReviewToolRecipe } from "./review-tools.js";

export interface ReviewToolWork {
  recipe: ReviewToolRecipe;
  values: Record<string, unknown>;
  projectRoot: string;
}

export type ReviewToolWorkResult = { result: ReviewToolExecutionResult } | { error: string };

if (process.send) process.once("message", async (message: ReviewToolWork) => {
  let response: ReviewToolWorkResult;
  try {
    response = { result: await executeReviewTool(new SingleReviewToolRunner(), message.recipe, message.values, message.projectRoot) };
  } catch (error) {
    response = { error: error instanceof Error ? error.message : String(error) };
  }
  process.send?.(response, (error) => {
    if (error) process.exitCode = 1;
    if (process.connected) process.disconnect?.();
  });
});
