use super::{MAX_QUESTIONS, choice};
use serde_json::{Value, json};

pub(super) fn request(model: &str, input: &str, task: &str, options: &[&str]) -> Value {
    let mut state = if options.len() > 1 {
        format!("原任务：{task}")
    } else {
        format!("Task: {task}")
    };
    let mut questions = json!({});
    if options.len() > 1 {
        let mut choices = json!({"none":"没有一条追问能明确地延续原任务的具体动作。"});
        for n in 1..=options.len() {
            choices[format!("q{n}")] = format!("Q{n}").into();
        }
        questions["pick"] = json!({"type":"choice","instructions":"找出直接落实原任务的追问，允许同义表达和跨语言。若仅涉及同一对象的其他操作、话题相关、缺少具体指代，请选 none。","criteria":choices});
    }
    for (i, q) in options.iter().enumerate() {
        let n = i + 1;
        let sep = if options.len() > 1 { "：" } else { ": " };
        state.push_str(&format!("\nQ{n}{sep}{q}"));
        questions[format!("q{n}")] = json!({
            "type":"choice",
            "instructions":format!("Compare Q{n} alone with the Task. Does it directly advance that specific operation? Do not assume missing context."),
            "criteria":{
                "related":"Shared object or theme, but a different action, project or goal.",
                "unclear":"Unrelated, or missing a specific action or object. A vague reference like this or it is insufficient.",
                "same":"A concrete decision about performing this very task. The purpose and action agree even if rephrased or translated."
            }
        });
    }
    json!({"model":model,(input):state,"questions":questions})
}

// The outer Option represents a valid service response. A valid but ambiguous
// set of scores is a deliberate abstention. Never use generated text as a quote.
pub(super) fn choose(reply: &Value, count: usize) -> Option<Option<usize>> {
    if !(1..=MAX_QUESTIONS).contains(&count)
        // A gateway may resolve the requested route to a different model ID.
        || reply.get("error").is_some()
        || reply.get("model").is_some_and(|m| !m.as_str().is_some_and(super::gateway::identifier))
        || reply["answers"].as_object()?.len() != count + usize::from(count > 1)
    {
        return None;
    }
    let mut best = (0., 0);
    let mut runner_up: f64 = 0.;
    for i in 0..count {
        let answer = &reply["answers"][format!("q{}", i + 1)];
        choice(answer, &["same", "related", "unclear"])?;
        let same = answer["probabilities"]["same"].as_f64()?;
        if same > best.0 {
            runner_up = best.0;
            best = (same, i);
        } else {
            runner_up = runner_up.max(same);
        }
    }
    if count > 1 {
        let pick = &reply["answers"]["pick"];
        let labels = &["none", "q1", "q2", "q3", "q4", "q5", "q6"][..=count];
        let index = choice(pick, labels)?;
        if index != best.1 + 1 || pick["probabilities"][labels[index]].as_f64()? < 0.8 {
            return Some(None);
        }
    }
    Some((best.0 >= 0.60 && runner_up < 0.60 && best.0 - runner_up >= 0.15).then_some(best.1))
}
