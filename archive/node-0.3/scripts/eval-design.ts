import { EVAL_LIMIT, runLibraryEval } from "./eval-lib.ts";

const samples = [false, true].map((deep) => {
  const { questions, outcomes, params } = runLibraryEval({ deep });
  const found = outcomes.filter(({ rank }) => rank !== null).length;
  const bits = found ? Math.log2(questions / found) : Infinity;
  return { deep, depth: params.searchPerQuery, questions, found, bits, outcomes };
});
for (const { deep, depth, questions, found, bits } of samples) {
  console.log(
    `deep=${deep}  candidates/list=${depth}  evidence@${EVAL_LIMIT} ${found}/${questions}  I=${bits.toFixed(4)} bits`,
  );
}
const [regular, deep] = samples;
if (regular && deep) {
  const changed = deep.outcomes.filter((row, i) => regular.outcomes[i]?.rank !== row.rank);
  console.log(
    `${changed.length} first-hit ranks changed. Success means a match to annotated evidence in the first ${EVAL_LIMIT}.`,
  );
}
