"""Tune passage thresholds offline from saved scores. Sends no request and calls no model.

python3 -I tune_threshold.py <freeze-dir> <scores-NAME.jsonl>... [--out DIR] [--repeats 20] [--seed 0]
    [--recall-floor 0.95] [--max-false-refusal 3/124] [--min-refusal 0.80] [--review 20] [--price-per-mtok P] [--final]

Each scores file (from score_candidates.py) is one arm, named after the file. The order follows Husain and Saha,
"How To Use Decision Models for Evals": set the floors, tune each arm's threshold on saved labels by cross-validation,
check whether the scores read as probabilities, then weigh cost. A threshold belongs to one model version.

Splits. A fifth of the questions of every kind (fixed seed) is held out and touched only by --final. The rest is split
by repeated five-fold cross-validation, stratified by kind; a question and all its candidates sit in one fold. Splits
depend only on the freeze and the seed, so every arm gets the same ones. A candidate without a score (never sent, not
open, or failed) is left out of every threshold and calibration figure: it is neither a negative nor a zero.
- Ranking (all questions; nothing is tuned): reorder each pool by score as rerank.ts does (scored candidates sorted
  into the slots scored candidates held, unscored ones stay put), then count questions with an `any` positive in the
  top 3 and top 8, and paired wins, losses and ties against lexical order.
- Keep or drop a passage (label `any`): on the training folds, take the highest threshold whose recall is at least the
  floor; report held-out precision, recall and F1 beside the same figures at 0.50, plus how many questions lose every
  evidence passage. A split with no threshold meeting the floor is counted infeasible; the floor is never relaxed.
  Held-out counts are pooled over the five folds of a repeat and averaged over repeats; tuned figures cover the
  feasible splits, 0.50 figures every split.
- Say the library lacks the answer: per question, the pool's best score (answerable when it holds a scored positive)
  and the unanswerable pool's best score; below the threshold means refuse. On the training folds take the highest
  threshold whose false refusal rate stays within the limit; the split is infeasible unless it also refuses at least
  the minimum share of unanswerable pools there. Report both held-out rates beside 0.50.
- Calibration (tuning questions): Brier score, five equal-count score groups, and Platt scaling on log-odds (scores
  clipped away from 0 and 1; raw scores when an arm's scores are not within 0 to 1), fitted out of fold.
- Cost: calls, input tokens and per-question time from the score rows; price per search with --price-per-mtok.

Writes report.json, report.txt (numbers and question ids only; also printed) and review-labels.jsonl (the highest-scoring
negatives of each arm: question id and candidate key, no text) into --out (default: the freeze directory), which must lie
outside the checkout.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import random
import statistics
import sys
import time

REPO = Path(__file__).resolve().parents[3]
FOLDS = 5
# score_candidates.py's BACKENDS: the backends a score row may name.
BACKENDS = ('gateway', 'rerank')
CLIP = 1e-6
EPSILON = 1e-9


def read_jsonl(path):
    """Read a JSON-lines file; exit naming the file when it cannot be opened, and with the line number when a line is
    not a JSON object."""
    rows = []
    try:
        lines = open(path, encoding='utf-8')
    except OSError as error:
        raise SystemExit(f'{path}: {error.strerror or error}') from error
    with lines:
        for number, line in enumerate(lines, 1):
            try:
                row = json.loads(line)
            except ValueError as error:
                raise SystemExit(f'{path}:{number}: not JSON ({error})') from error
            if not isinstance(row, dict):
                raise SystemExit(f'{path}:{number}: not a JSON object')
            rows.append(row)
    return rows


class Freeze:
    """Frozen pools: questions in order, their kinds, candidates in lexical order and unanswerable keys."""

    def __init__(self, questions, kinds, pools, unanswerable):
        self.questions, self.kinds, self.pools, self.unanswerable = questions, kinds, pools, unanswerable
        self.known = {(qid, c['key']) for qid, pool in pools.items() for c in pool}


def load_freeze(directory):
    """Read pools.jsonl, candidates.jsonl and unanswerable.jsonl. Exit on a shape or consistency error.

    Each candidate keeps key, any, strict and rank only. Unanswerable keys must come from the question's pool and hold
    no `any` positive.
    """
    directory = Path(directory)
    questions, kinds, pools, unanswerable = [], {}, {}, {}
    for row in read_jsonl(directory / 'pools.jsonl'):
        if not isinstance(row.get('id'), str) or not isinstance(row.get('kind'), str) or row['id'] in kinds:
            raise SystemExit('pools.jsonl: every row needs a distinct id and a kind')
        questions.append(row['id'])
        kinds[row['id']] = row['kind']
        pools[row['id']] = []
    for row in read_jsonl(directory / 'candidates.jsonl'):
        pool = pools.get(row.get('id'))
        if (pool is None or not isinstance(row.get('key'), str) or type(row.get('any')) is not bool
                or type(row.get('strict')) is not bool or type(row.get('rank')) is not int
                or any(c['key'] == row['key'] for c in pool)):
            raise SystemExit('candidates.jsonl: every row needs a known id, a key unique in its pool, any, strict, rank')
        pool.append({'key': row['key'], 'any': row['any'], 'strict': row['strict'], 'rank': row['rank']})
    for row in read_jsonl(directory / 'unanswerable.jsonl'):
        pool = {c['key']: c for c in pools.get(row.get('id'), [])}
        keys = row.get('keys')
        if row.get('id') not in kinds or not isinstance(keys, list) or any(
                k not in pool or pool[k]['any'] for k in keys):
            raise SystemExit('unanswerable.jsonl: keys must come from the pool and hold no evidence passage')
        unanswerable[row['id']] = set(keys)
    if set(unanswerable) != set(kinds):
        raise SystemExit('unanswerable.jsonl must have one row per question')
    return Freeze(questions, kinds, pools, unanswerable)


class Arm:
    """One scores file: name, backend, model, query form, {(id, key): score}, failures and calls."""

    def __init__(self, name, meta, scores, failed, calls):
        self.name, self.meta, self.scores, self.failed, self.calls = name, meta, scores, failed, calls


def is_number(value):
    return type(value) in (int, float) and math.isfinite(value)


def load_arm(path, freeze):
    """Read one scores file. Exit when a row names an unknown candidate or a backend not in BACKENDS, scores one twice,
    has neither score nor error, or when rows mix backends, models or query forms. A failed row followed by a score
    counts as scored."""
    path = Path(path)
    name = path.stem[len('scores-'):] if path.stem.startswith('scores-') else path.stem
    scores, errors, calls, meta = {}, set(), {}, set()
    for number, row in enumerate(read_jsonl(path), 1):
        pair = (row.get('id'), row.get('key'))
        if pair not in freeze.known:
            raise SystemExit(f'{path.name}:{number}: no such candidate in the freeze')
        if row.get('backend') not in BACKENDS:
            raise SystemExit(f"{path.name}:{number}: backend {row.get('backend')!r} is not one this kit writes "
                             f"({' or '.join(BACKENDS)})")
        meta.add((row.get('backend'), row.get('model'), row.get('query')))
        if 'score' in row:
            if not is_number(row['score']) or pair in scores:
                raise SystemExit(f'{path.name}:{number}: a score must be a number given once per candidate')
            scores[pair] = float(row['score'])
        elif isinstance(row.get('error'), str):
            errors.add(pair)
        else:
            raise SystemExit(f'{path.name}:{number}: a row needs a score or an error')
        call = row.get('call') if isinstance(row.get('call'), str) else f'row-{number}'
        calls.setdefault(call, {'id': pair[0], 'ms': row.get('ms'), 'tokens': row.get('input_tokens')})
    if len(meta) > 1:
        raise SystemExit(f'{path.name} mixes backends, models or query forms')
    backend, model, query = next(iter(meta), (None, None, None))
    return Arm(name, {'backend': backend, 'model': model, 'query': query}, scores, len(errors - set(scores)), calls)


# ---------------------------------------------------------------------------------------------------------------------
# Splits
# ---------------------------------------------------------------------------------------------------------------------

def holdout_ids(ids, kinds, seed):
    """Return the held-out fifth: round(n / 5) questions of each kind, chosen with a fixed seed."""
    rng = random.Random(f'holdout:{seed}')
    held = set()
    for kind in sorted({kinds[q] for q in ids}):
        group = sorted(q for q in ids if kinds[q] == kind)
        rng.shuffle(group)
        held.update(group[:round(len(group) / FOLDS)])
    return held


def cv_splits(ids, kinds, seed, repeats):
    """Return one {question id: fold} map per repeat: shuffled within each kind, then dealt round-robin."""
    splits = []
    for repeat in range(repeats):
        rng = random.Random(f'folds:{seed}:{repeat}')
        fold_of, offset = {}, 0
        for kind in sorted({kinds[q] for q in ids}):
            group = sorted(q for q in ids if kinds[q] == kind)
            rng.shuffle(group)
            for i, qid in enumerate(group):
                fold_of[qid] = (offset + i) % FOLDS
            offset += len(group)
        splits.append(fold_of)
    return splits


def each_split(splits, tuning):
    """Yield (repeat, train ids, test ids) for every fold with at least one held-out question."""
    for repeat, fold_of in enumerate(splits):
        for fold in range(FOLDS):
            test = [q for q in tuning if fold_of[q] == fold]
            if test:
                yield repeat, [q for q in tuning if fold_of[q] != fold], test


# ---------------------------------------------------------------------------------------------------------------------
# Ranking
# ---------------------------------------------------------------------------------------------------------------------

def rerank_order(pool, scores):
    """Return pool reordered as rerank.ts does: scored candidates sorted by score (stable) into the slots scored
    candidates held; unscored candidates keep their slots. scores: {key: score}."""
    slots = [i for i, c in enumerate(pool) if c['key'] in scores]
    ranked = sorted(slots, key=lambda i: -scores[pool[i]['key']])
    order = list(range(len(pool)))
    for slot, index in zip(slots, ranked):
        order[slot] = index
    return [pool[i] for i in order]


def ranking(freeze, arm):
    hit = {}
    for qid in freeze.questions:
        pool = freeze.pools[qid]
        mine = rerank_order(pool, {c['key']: arm.scores[(qid, c['key'])] for c in pool if (qid, c['key']) in arm.scores})
        hit[qid] = {(order, k): any(c['any'] for c in ranked[:k])
                    for order, ranked in (('lexical', pool), ('arm', mine)) for k in (3, 8)}
    result = {'questions': len(freeze.questions),
              'pool': sum(1 for q in freeze.questions if any(c['any'] for c in freeze.pools[q]))}
    for k in (3, 8):
        result[f'lexical_top{k}'] = sum(hit[q][('lexical', k)] for q in freeze.questions)
        result[f'top{k}'] = sum(hit[q][('arm', k)] for q in freeze.questions)
        wins = [q for q in freeze.questions if hit[q][('arm', k)] and not hit[q][('lexical', k)]]
        losses = [q for q in freeze.questions if hit[q][('lexical', k)] and not hit[q][('arm', k)]]
        result[f'vs_lexical_top{k}'] = {'wins': len(wins), 'losses': len(losses),
                                         'ties': len(freeze.questions) - len(wins) - len(losses)}
        result[f'wins_top{k}'], result[f'losses_top{k}'] = wins, losses
    return result


# ---------------------------------------------------------------------------------------------------------------------
# Keep or drop a passage
# ---------------------------------------------------------------------------------------------------------------------

def passage_samples(freeze, arm, ids):
    """Return [(question id, score, any)] for the scored candidates of the given questions."""
    return [(qid, arm.scores[(qid, c['key'])], c['any']) for qid in ids for c in freeze.pools[qid]
            if (qid, c['key']) in arm.scores]


def keep_threshold(samples, floor):
    """Highest threshold t with recall(score >= t) >= floor over [(id, score, label)]; None without positives."""
    positives = sorted((s for _, s, y in samples if y), reverse=True)
    if not positives:
        return None
    need = math.ceil(floor * len(positives) - EPSILON)
    return positives[need - 1] if need > 0 else math.inf


def keep_counts(freeze, arm, ids, threshold):
    """Confusion counts at threshold, and questions whose evidence is all scored and all below it."""
    counts = {'tp': 0, 'fp': 0, 'fn': 0, 'with_evidence': 0, 'dropped': 0}
    for qid in ids:
        positives = [arm.scores.get((qid, c['key'])) for c in freeze.pools[qid] if c['any']]
        if positives:
            counts['with_evidence'] += 1
            if all(s is not None and s < threshold for s in positives):
                counts['dropped'] += 1
        for c in freeze.pools[qid]:
            s = arm.scores.get((qid, c['key']))
            if s is not None:
                keep = s >= threshold
                key = ('tp' if keep else 'fn') if c['any'] else ('fp' if keep else None)
                if key:
                    counts[key] += 1
    return counts


def keep_rates(counts):
    tp, fp, fn = counts['tp'], counts['fp'], counts['fn']
    precision = tp / (tp + fp) if tp + fp else None
    recall = tp / (tp + fn) if tp + fn else None
    if precision is None or recall is None:
        f1 = None
    else:
        f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
    return {'precision': precision, 'recall': recall, 'f1': f1, 'evidence_dropped': counts['dropped'],
            'questions_with_evidence': counts['with_evidence']}


def mean(values):
    values = [v for v in values if v is not None]
    return statistics.fmean(values) if values else None


def spread(values):
    values = sorted(v for v in values if v is not None)
    return {'median': statistics.median(values), 'min': values[0], 'max': values[-1]} if values else None


def add(total, counts):
    for key, value in counts.items():
        total[key] = total.get(key, 0) + value


def averaged(per_repeat):
    """Mean over repeats of each pooled rate; repeats without a feasible split are left out."""
    keys = ('precision', 'recall', 'f1', 'evidence_dropped', 'questions_with_evidence')
    return {key: mean(rates[key] for rates in per_repeat) for key in keys}


def keep_decision(freeze, arm, tuning, holdout, splits, floor, final):
    tuned, half, chosen, infeasible, count = {}, {}, [], 0, 0
    for repeat, train, test in each_split(splits, tuning):
        count += 1
        add(half.setdefault(repeat, {}), keep_counts(freeze, arm, test, 0.5))
        threshold = keep_threshold(passage_samples(freeze, arm, train), floor)
        if threshold is None:
            infeasible += 1
            continue
        chosen.append(threshold)
        add(tuned.setdefault(repeat, {}), keep_counts(freeze, arm, test, threshold))
    threshold = keep_threshold(passage_samples(freeze, arm, tuning), floor)
    result = {'floor': floor, 'threshold': threshold, 'feasible': threshold is not None, 'splits': count,
              'infeasible': infeasible, 'thresholds': spread(chosen),
              'tuned': averaged([keep_rates(c) for c in tuned.values()]),
              'at_0_50': averaged([keep_rates(c) for c in half.values()]),
              'scored_tuning_candidates': len(passage_samples(freeze, arm, tuning))}
    if final:
        result['final'] = {**(keep_rates(keep_counts(freeze, arm, holdout, threshold)) if threshold is not None
                              else {'precision': None, 'recall': None, 'f1': None}),
                           'at_0_50': keep_rates(keep_counts(freeze, arm, holdout, 0.5)), 'questions': len(holdout)}
    return result


# ---------------------------------------------------------------------------------------------------------------------
# Say the library lacks the answer
# ---------------------------------------------------------------------------------------------------------------------

def pool_maxima(freeze, arm, ids):
    """Return ([best score of each pool holding a scored positive], [best score of each scored unanswerable pool])."""
    answerable, unanswerable = [], []
    for qid in ids:
        scored = [(c, arm.scores[(qid, c['key'])]) for c in freeze.pools[qid] if (qid, c['key']) in arm.scores]
        if any(c['any'] for c, _ in scored):
            answerable.append(max(s for _, s in scored))
        rest = [s for c, s in scored if c['key'] in freeze.unanswerable[qid]]
        if rest:
            unanswerable.append(max(rest))
    return answerable, unanswerable


def refusal_threshold(answerable, max_false_refusal):
    """Highest t such that the share of answerable maxima below t stays within max_false_refusal; None if empty."""
    ordered = sorted(answerable)
    if not ordered:
        return None
    allowed = math.floor(max_false_refusal * len(ordered) + EPSILON)
    return ordered[allowed] if allowed < len(ordered) else math.inf


def below(values, threshold):
    return sum(1 for v in values if v < threshold)


def abstain_decision(freeze, arm, tuning, holdout, splits, max_false_refusal, min_refusal, final):
    tuned, half, chosen, training_refusal, infeasible, count = {}, {}, [], [], 0, 0

    def pick(ids):
        answerable, unanswerable = pool_maxima(freeze, arm, ids)
        threshold = refusal_threshold(answerable, max_false_refusal)
        rate = below(unanswerable, threshold) / len(unanswerable) if threshold is not None and unanswerable else None
        return threshold, rate, rate is not None and rate >= min_refusal - EPSILON

    for repeat, train, test in each_split(splits, tuning):
        count += 1
        threshold, rate, feasible = pick(train)
        training_refusal.append(rate)
        answerable, unanswerable = pool_maxima(freeze, arm, test)
        for total, t in ((tuned, threshold if feasible else None), (half, 0.5)):
            if t is not None:
                add(total.setdefault(repeat, {}), {'false': below(answerable, t), 'answerable': len(answerable),
                                                   'refused': below(unanswerable, t),
                                                   'unanswerable': len(unanswerable)})
        if not feasible:
            infeasible += 1
            continue
        chosen.append(threshold)

    def rates(counts):
        return {'false_refusal': counts['false'] / counts['answerable'] if counts['answerable'] else None,
                'refusal': counts['refused'] / counts['unanswerable'] if counts['unanswerable'] else None}

    def averaged_rates(per_repeat):
        return {key: mean(rates(c)[key] for c in per_repeat.values()) for key in ('false_refusal', 'refusal')}

    threshold, rate, feasible = pick(tuning)
    answerable, unanswerable = pool_maxima(freeze, arm, tuning)
    result = {'max_false_refusal': max_false_refusal, 'min_refusal': min_refusal,
              'threshold': threshold if feasible else None, 'feasible': feasible, 'splits': count,
              'infeasible': infeasible, 'thresholds': spread(chosen),
              'training_refusal_at_limit': mean(training_refusal),
              'tuning_refusal_at_limit': rate, 'answerable_pools': len(answerable),
              'unanswerable_pools': len(unanswerable), 'tuned': averaged_rates(tuned), 'at_0_50': averaged_rates(half)}
    if final:
        answerable, unanswerable = pool_maxima(freeze, arm, holdout)

        def at(t):
            return rates({'false': below(answerable, t), 'answerable': len(answerable),
                          'refused': below(unanswerable, t), 'unanswerable': len(unanswerable)})

        result['final'] = {**(at(threshold) if feasible else {'false_refusal': None, 'refusal': None}),
                           'at_0_50': at(0.5), 'questions': len(holdout)}
    return result


# ---------------------------------------------------------------------------------------------------------------------
# Calibration
# ---------------------------------------------------------------------------------------------------------------------

def sigmoid(z):
    return 1 / (1 + math.exp(-z)) if z >= 0 else math.exp(z) / (1 + math.exp(z))


def softplus(z):
    return max(z, 0) + math.log1p(math.exp(-abs(z)))


def fit_platt(xs, ys):
    """Fit p = sigmoid(a * x + b) by Newton's method with a backtracking line search; return (a, b).

    Targets use Platt's smoothing, (positives + 1) / (positives + 2) and 1 / (negatives + 2), so a fold with one class
    or separable scores still gives finite parameters.
    """
    positives = sum(1 for y in ys if y)
    negatives = len(ys) - positives
    targets = [(positives + 1) / (positives + 2) if y else 1 / (negatives + 2) for y in ys]
    a, b = 0.0, math.log((positives + 1) / (negatives + 1))

    def loss(a_, b_):
        return sum(softplus(a_ * x + b_) - t * (a_ * x + b_) for x, t in zip(xs, targets))

    current = loss(a, b)
    for _ in range(100):
        ga = gb = haa = hab = hbb = 0.0
        for x, t in zip(xs, targets):
            p = sigmoid(a * x + b)
            ga += (p - t) * x
            gb += p - t
            w = p * (1 - p)
            haa += w * x * x
            hab += w * x
            hbb += w
        haa += 1e-12
        hbb += 1e-12
        det = haa * hbb - hab * hab
        if det <= 0:
            break
        da = -(hbb * ga - hab * gb) / det
        db = -(haa * gb - hab * ga) / det
        step, slope = 1.0, ga * da + gb * db
        while step > 1e-10:
            trial = loss(a + step * da, b + step * db)
            if trial <= current + 1e-4 * step * slope:
                break
            step /= 2
        else:
            break
        a, b, current = a + step * da, b + step * db, trial
        if max(abs(step * da), abs(step * db)) < 1e-9:
            break
    return a, b


def brier(probabilities, labels):
    return statistics.fmean((p - y) ** 2 for p, y in zip(probabilities, labels)) if labels else None


def groups(scores, labels):
    """Five equal-count groups by score: mean score, observed positive rate and size."""
    ordered = sorted(zip(scores, labels))
    out = []
    for g in range(FOLDS):
        part = ordered[g * len(ordered) // FOLDS:(g + 1) * len(ordered) // FOLDS]
        if part:
            out.append({'mean_score': statistics.fmean(s for s, _ in part),
                        'positive_rate': sum(1 for _, y in part if y) / len(part), 'n': len(part)})
    return out


def calibration(freeze, arm, tuning, holdout, splits, final):
    samples = passage_samples(freeze, arm, tuning)
    probability = all(0 <= s <= 1 for s in arm.scores.values())

    def feature(s):
        if not probability:
            return s
        s = min(max(s, CLIP), 1 - CLIP)
        return math.log(s / (1 - s))

    labels = [int(y) for _, _, y in samples]
    result = {'n': len(samples), 'probability_scale': probability,
              'brier': brier([s for _, s, _ in samples], labels) if probability else None,
              'groups': groups([s for _, s, _ in samples], labels)}
    briers, first = [], None
    for repeat, fold_of in enumerate(splits):
        predicted = {}
        for fold in range(FOLDS):
            test = [i for i, (q, _, _) in enumerate(samples) if fold_of[q] == fold]
            train = [i for i, (q, _, _) in enumerate(samples) if fold_of[q] != fold]
            if not test or not train:
                continue
            a, b = fit_platt([feature(samples[i][1]) for i in train], [labels[i] for i in train])
            for i in test:
                predicted[i] = sigmoid(a * feature(samples[i][1]) + b)
        ordered = sorted(predicted)
        briers.append(brier([predicted[i] for i in ordered], [labels[i] for i in ordered]))
        if first is None:
            first = groups([predicted[i] for i in ordered], [labels[i] for i in ordered])
    result['brier_platt'] = mean(briers)
    result['groups_platt'] = first
    if final and samples:
        a, b = fit_platt([feature(s) for _, s, _ in samples], labels)
        held = passage_samples(freeze, arm, holdout)
        held_labels = [int(y) for _, _, y in held]
        result['final'] = {'n': len(held),
                           'brier': brier([s for _, s, _ in held], held_labels) if probability else None,
                           'brier_platt': brier([sigmoid(a * feature(s) + b) for _, s, _ in held], held_labels),
                           'platt': {'a': a, 'b': b}}
    return result


# ---------------------------------------------------------------------------------------------------------------------
# Cost and label review
# ---------------------------------------------------------------------------------------------------------------------

def cost(arm, price_per_mtok):
    calls = list(arm.calls.values())
    known = [c['tokens'] for c in calls if is_number(c['tokens'])]
    per_question = {}
    for c in calls:
        if is_number(c['ms']):
            per_question.setdefault(c['id'], []).append(c['ms'])
    questions = len({c['id'] for c in calls})
    tokens = sum(known)
    per_search = tokens / questions if questions else None
    return {'calls': len(calls), 'input_tokens': tokens, 'calls_without_tokens': len(calls) - len(known),
            'questions': questions, 'input_tokens_per_search': per_search,
            'ms_per_call': mean(ms for values in per_question.values() for ms in values),
            'ms_per_question_serial': mean(sum(v) for v in per_question.values()),
            'ms_per_question_longest_call': mean(max(v) for v in per_question.values()),
            'price_per_mtok': price_per_mtok,
            'price_per_search': per_search * price_per_mtok / 1e6 if per_search is not None and price_per_mtok
            else None}


def review_negatives(freeze, arm, holdout, count):
    """The count highest-scoring negatives: question id and candidate key only, for a person to check the label."""
    rows = [(score, qid, key) for (qid, key), score in arm.scores.items()
            if not next(c for c in freeze.pools[qid] if c['key'] == key)['any']]
    rows.sort(key=lambda r: (-r[0], r[1], r[2]))
    rank = {(qid, c['key']): c['rank'] for qid, pool in freeze.pools.items() for c in pool}
    return [{'arm': arm.name, 'id': qid, 'key': key, 'score': score, 'rank': rank[(qid, key)],
             'holdout': qid in holdout} for score, qid, key in rows[:count]]


# ---------------------------------------------------------------------------------------------------------------------
# Report
# ---------------------------------------------------------------------------------------------------------------------

def analyse(freeze, arms, *, repeats, seed, recall_floor, max_false_refusal, min_refusal, review, price_per_mtok,
            final):
    """Return the report as a dict. Deterministic for the same inputs: no clock, no unseeded randomness."""
    holdout = holdout_ids(freeze.questions, freeze.kinds, seed)
    tuning = [q for q in freeze.questions if q not in holdout]
    splits = cv_splits(tuning, freeze.kinds, seed, repeats)
    fingerprint = hashlib.sha256(json.dumps({'holdout': sorted(holdout), 'folds': splits},
                                            sort_keys=True).encode()).hexdigest()[:16]
    report = {
        'settings': {'repeats': repeats, 'folds': FOLDS, 'seed': seed, 'recall_floor': recall_floor,
                     'max_false_refusal': max_false_refusal, 'min_refusal': min_refusal, 'final': final,
                     'price_per_mtok': price_per_mtok},
        'freeze': {'questions': len(freeze.questions), 'candidates': len(freeze.known),
                   'positives': sum(c['any'] for pool in freeze.pools.values() for c in pool)},
        'splits': {'fingerprint': fingerprint, 'holdout': sorted(holdout), 'tuning': tuning, 'folds': splits},
        'arms': {},
    }
    for arm in arms:
        report['arms'][arm.name] = {
            **arm.meta, 'splits': fingerprint, 'scored': len(arm.scores), 'failed': arm.failed,
            'unscored': len(freeze.known) - len(arm.scores),
            'ranking': ranking(freeze, arm),
            'keep': keep_decision(freeze, arm, tuning, holdout, splits, recall_floor, final),
            'abstain': abstain_decision(freeze, arm, tuning, holdout, splits, max_false_refusal, min_refusal, final),
            'calibration': calibration(freeze, arm, tuning, holdout, splits, final),
            'cost': cost(arm, price_per_mtok),
            'review': review_negatives(freeze, arm, holdout, review)}
    return report


def number(value, digits=3):
    """Format a report value: '-' for missing, integers as they are, other numbers with the given decimals."""
    if value is None:
        return '-'
    if isinstance(value, float) and math.isinf(value):
        return 'inf'
    if isinstance(value, int):
        return str(value)
    return f'{value:.{digits}f}'


def text_report(report):
    s, f = report['settings'], report['freeze']
    lines = [f"freeze: questions {f['questions']}, candidates {f['candidates']}, positives (any) {f['positives']}",
             f"splits {report['splits']['fingerprint']}: holdout {len(report['splits']['holdout'])} "
             f"({', '.join(report['splits']['holdout'])}), tuning {len(report['splits']['tuning'])}, "
             f"{s['folds']} folds x {s['repeats']} repeats, seed {s['seed']}",
             f"floors: keep recall >= {s['recall_floor']}; abstain false refusal <= {number(s['max_false_refusal'], 4)},"
             f" refusal >= {s['min_refusal']}; final {'on' if s['final'] else 'off (add --final once)'}"]
    for name, arm in report['arms'].items():
        r, k, a, c, cost_ = arm['ranking'], arm['keep'], arm['abstain'], arm['calibration'], arm['cost']
        lines += ['', f"arm {name}: backend {arm['backend']}, model {arm['model']}, query {arm['query']}; scored "
                      f"{arm['scored']}, failed {arm['failed']}, unscored {arm['unscored']}",
                  f"  ranking (any, all {r['questions']} questions): pool {r['pool']}; lexical top3 {r['lexical_top3']}"
                  f" top8 {r['lexical_top8']}; arm top3 {r['top3']} top8 {r['top8']}; vs lexical top3 W/L/T "
                  f"{r['vs_lexical_top3']['wins']}/{r['vs_lexical_top3']['losses']}/{r['vs_lexical_top3']['ties']},"
                  f" top8 {r['vs_lexical_top8']['wins']}/{r['vs_lexical_top8']['losses']}/{r['vs_lexical_top8']['ties']}",
                  f"    top3 losses: {', '.join(r['losses_top3']) or '-'}; top8 losses: {', '.join(r['losses_top8']) or '-'}"]
        spread_ = k['thresholds'] or {}
        lines += [f"  keep (recall >= {k['floor']}): threshold {number(k['threshold'], 4)}; per split median "
                  f"{number(spread_.get('median'), 4)} [{number(spread_.get('min'), 4)}, {number(spread_.get('max'), 4)}];"
                  f" infeasible {k['infeasible']}/{k['splits']}",
                  f"    held-out tuned: precision {number(k['tuned']['precision'])} recall {number(k['tuned']['recall'])}"
                  f" F1 {number(k['tuned']['f1'])}; evidence dropped {number(k['tuned']['evidence_dropped'], 1)} of "
                  f"{number(k['tuned']['questions_with_evidence'], 1)} questions",
                  f"    held-out at 0.50: precision {number(k['at_0_50']['precision'])} recall "
                  f"{number(k['at_0_50']['recall'])} F1 {number(k['at_0_50']['f1'])}; evidence dropped "
                  f"{number(k['at_0_50']['evidence_dropped'], 1)} of {number(k['at_0_50']['questions_with_evidence'], 1)}"]
        spread_ = a['thresholds'] or {}
        lines += [f"  abstain: threshold {number(a['threshold'], 4)} (feasible {a['feasible']}); per split median "
                  f"{number(spread_.get('median'), 4)} [{number(spread_.get('min'), 4)}, {number(spread_.get('max'), 4)}];"
                  f" infeasible {a['infeasible']}/{a['splits']}; pools answerable {a['answerable_pools']}, "
                  f"unanswerable {a['unanswerable_pools']}",
                  f"    held-out tuned: false refusal {number(a['tuned']['false_refusal'])} refusal "
                  f"{number(a['tuned']['refusal'])}; at 0.50: false refusal {number(a['at_0_50']['false_refusal'])} "
                  f"refusal {number(a['at_0_50']['refusal'])}; training refusal at the false-refusal limit "
                  f"{number(a['training_refusal_at_limit'])}"]
        lines += [f"  calibration ({c['n']} tuning candidates): Brier {number(c['brier'], 4)}, Platt out of fold "
                  f"{number(c['brier_platt'], 4)}",
                  '    groups (mean score / positive rate / n): ' + '; '.join(
                      f"{number(g['mean_score'])}/{number(g['positive_rate'])}/{g['n']}" for g in c['groups'])]
        lines += [f"  cost: calls {cost_['calls']}, input tokens {cost_['input_tokens']} (calls without tokens "
                  f"{cost_['calls_without_tokens']}), per search {number(cost_['input_tokens_per_search'], 1)}; ms per "
                  f"call {number(cost_['ms_per_call'], 1)}, per question serial {number(cost_['ms_per_question_serial'], 1)}"
                  f", longest call {number(cost_['ms_per_question_longest_call'], 1)}; price per search "
                  f"{number(cost_['price_per_search'], 6)}"]
        for key, label in (('keep', 'keep'), ('abstain', 'abstain')):
            final = arm[key].get('final')
            if final:
                lines.append(f"  final ({label}, {final['questions']} held-out questions): " + ', '.join(
                    f'{name_} {number(value)}' for name_, value in final.items()
                    if name_ not in ('at_0_50', 'questions')) + '; at 0.50: ' + ', '.join(
                    f'{name_} {number(value)}' for name_, value in final['at_0_50'].items()))
        if c.get('final'):
            lines.append(f"  final (calibration): Brier {number(c['final']['brier'], 4)}, Platt "
                         f"{number(c['final']['brier_platt'], 4)} on {c['final']['n']} held-out candidates")
    lines += ['', 'side by side', ' | '.join(['arm', 'top3', 'top8', 'W/L top3', 'keep thr', 'keep R', 'keep P',
                                              'dropped', 'abstain thr', 'false ref', 'refusal', 'infeasible k/a',
                                              'Brier/Platt', 'tokens/search', 'price/search'])]
    for name, arm in report['arms'].items():
        r, k, a, c, cost_ = arm['ranking'], arm['keep'], arm['abstain'], arm['calibration'], arm['cost']
        lines.append(' | '.join([
            name, str(r['top3']), str(r['top8']), f"{r['vs_lexical_top3']['wins']}/{r['vs_lexical_top3']['losses']}",
            number(k['threshold'], 4), number(k['tuned']['recall']), number(k['tuned']['precision']),
            number(k['tuned']['evidence_dropped'], 1), number(a['threshold'], 4), number(a['tuned']['false_refusal']),
            number(a['tuned']['refusal']), f"{k['infeasible']}/{a['infeasible']}",
            f"{number(c['brier'], 4)}/{number(c['brier_platt'], 4)}", number(cost_['input_tokens_per_search'], 1),
            number(cost_['price_per_search'], 6)]))
    return '\n'.join(lines) + '\n'


def jsonable(value):
    """Replace infinite thresholds (possible only at extreme floors) with the string 'inf' so the JSON stays valid."""
    if isinstance(value, float) and math.isinf(value):
        return 'inf' if value > 0 else '-inf'
    if isinstance(value, dict):
        return {key: jsonable(item) for key, item in value.items()}
    if isinstance(value, list):
        return [jsonable(item) for item in value]
    return value


def write(path, text):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, 'w', encoding='utf-8') as out:
        out.write(text)


def fraction(text):
    numerator, _, denominator = text.partition('/')
    try:
        value = float(numerator) / float(denominator) if denominator else float(text)
    except (ValueError, ZeroDivisionError) as error:
        raise argparse.ArgumentTypeError('expected a number or a fraction such as 3/124') from error
    if not 0 <= value < 1:
        raise argparse.ArgumentTypeError('must be at least 0 and below 1')
    return value


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('freeze_dir', type=Path)
    parser.add_argument('scores', type=Path, nargs='+', help='one scores-NAME.jsonl per arm')
    parser.add_argument('--out', type=Path, help='report directory (default: the freeze directory)')
    parser.add_argument('--repeats', type=int, default=20)
    parser.add_argument('--seed', type=int, default=0)
    parser.add_argument('--recall-floor', type=float, default=0.95)
    parser.add_argument('--max-false-refusal', type=fraction, default=fraction('3/124'))
    parser.add_argument('--min-refusal', type=float, default=0.80)
    parser.add_argument('--review', type=int, default=20, help='highest-scoring negatives per arm to list for review')
    parser.add_argument('--price-per-mtok', type=float, help='price per million input tokens')
    parser.add_argument('--final', action='store_true', help='also evaluate on the held-out fifth; do this once')
    args = parser.parse_args(argv)
    if args.repeats < 1 or args.review < 0 or not 0 < args.recall_floor <= 1 or not 0 <= args.min_refusal <= 1:
        parser.error('--repeats >= 1, --review >= 0, 0 < --recall-floor <= 1 and 0 <= --min-refusal <= 1')
    out = (args.out or args.freeze_dir).resolve()
    if out == REPO or out.is_relative_to(REPO):
        parser.error('--out must be outside the checkout')
    started = time.monotonic()
    freeze = load_freeze(args.freeze_dir)
    arms = [load_arm(path, freeze) for path in args.scores]
    if len({arm.name for arm in arms}) != len(arms):
        parser.error('two scores files give the same arm name')
    report = analyse(freeze, arms, repeats=args.repeats, seed=args.seed, recall_floor=args.recall_floor,
                     max_false_refusal=args.max_false_refusal, min_refusal=args.min_refusal, review=args.review,
                     price_per_mtok=args.price_per_mtok, final=args.final)
    reviews = [row for arm in report['arms'].values() for row in arm.pop('review')]
    text = text_report(report)
    out.mkdir(mode=0o700, parents=True, exist_ok=True)
    write(out / 'report.json', json.dumps(jsonable(report), indent=1, allow_nan=False) + '\n')
    write(out / 'report.txt', text)
    write(out / 'review-labels.jsonl', ''.join(json.dumps(row) + '\n' for row in reviews))
    sys.stdout.write(text)
    print(f'{time.monotonic() - started:.1f} s; wrote report.json, report.txt and review-labels.jsonl', file=sys.stderr)


if __name__ == '__main__':
    main()
